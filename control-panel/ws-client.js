// 최소 RFC6455 WebSocket 클라이언트 - Chrome DevTools Protocol(CDP)에 붙기 위한 용도로만
// 필요한 만큼만 직접 구현한다. 이 오프라인 번들엔 ws 패키지가 없고 인터넷이 안 되는
// 환경이라 npm install도 불가능하며, 이 Node 버전(20.18.1)엔 전역 WebSocket도 없다
// (직접 확인함: `node -e "console.log(typeof WebSocket)"` -> undefined).
// CDP는 항상 로컬(127.0.0.1)에 평문 ws://로만 붙으므로 wss/TLS는 구현하지 않는다.

const net = require("net");
const crypto = require("crypto");
const { EventEmitter } = require("events");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"; // RFC6455 고정 GUID

// ws://host:port/path 형태만 지원(CDP가 실제로 주는 형식). 다른 스킴은 에러.
function parseWsUrl(wsUrl) {
  const u = new URL(wsUrl);
  if (u.protocol !== "ws:") throw new Error(`ws:// 만 지원합니다: ${wsUrl}`);
  return { host: u.hostname, port: Number(u.port) || 80, path: u.pathname + u.search };
}

class CdpSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this._recvBuf = Buffer.alloc(0);
    this._fragments = []; // 진행 중인 조각난 메시지(fin=0 연속) 모음
    this._fragmentOpcode = null;
    this._closed = false;
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => { this._closed = true; this.emit("close"); });
    socket.on("error", (err) => this.emit("error", err));
  }

  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const { host, port, path } = parseWsUrl(wsUrl);
      const key = crypto.randomBytes(16).toString("base64");
      const socket = net.connect({ host, port }, () => {
        const req =
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`;
        socket.write(req);
      });
      socket.once("error", reject);

      // 핸드셰이크 응답(HTTP 헤더)만 별도로 파싱한다 - 헤더 끝(\r\n\r\n) 이후 바이트가
      // 이미 도착해 있을 수 있으므로(파이프라이닝), 남은 바이트는 프레임 파서로 그대로 넘긴다.
      let headerBuf = Buffer.alloc(0);
      function onHandshakeData(chunk) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = headerBuf.slice(0, idx).toString("latin1");
        const rest = headerBuf.slice(idx + 4);
        socket.removeListener("data", onHandshakeData);
        socket.removeListener("error", reject);

        const statusLine = headerText.split("\r\n")[0];
        if (!/\s101\s/.test(statusLine)) {
          socket.destroy();
          return reject(new Error(`WebSocket 핸드셰이크 실패: ${statusLine}`));
        }
        const acceptMatch = /sec-websocket-accept:\s*(\S+)/i.exec(headerText);
        const expected = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
        if (!acceptMatch || acceptMatch[1] !== expected) {
          socket.destroy();
          return reject(new Error("WebSocket 핸드셰이크 서명이 안 맞습니다."));
        }
        const cdp = new CdpSocket(socket);
        if (rest.length) cdp._onData(rest);
        resolve(cdp);
      }
      socket.on("data", onHandshakeData);
    });
  }

  // 클라이언트->서버 프레임은 RFC6455에 의해 반드시 마스킹해야 한다.
  send(text) {
    if (this._closed) return;
    const payload = Buffer.from(text, "utf8");
    const maskKey = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ maskKey[i % 4];

    let lenBytes;
    if (payload.length < 126) {
      lenBytes = Buffer.from([0x80 | payload.length]);
    } else if (payload.length < 65536) {
      lenBytes = Buffer.alloc(3);
      lenBytes[0] = 0x80 | 126;
      lenBytes.writeUInt16BE(payload.length, 1);
    } else {
      lenBytes = Buffer.alloc(9);
      lenBytes[0] = 0x80 | 127;
      // 64비트 길이 중 상위 32비트는 이 용도(CDP 메시지)에서 절대 안 쓰이므로 0으로 고정.
      lenBytes.writeUInt32BE(0, 1);
      lenBytes.writeUInt32BE(payload.length, 5);
    }
    this.socket.write(Buffer.concat([Buffer.from([0x81]), lenBytes, maskKey, masked])); // 0x81 = FIN=1, opcode=0x1(text)
  }

  close() {
    if (this._closed) return;
    try {
      this.socket.write(Buffer.from([0x88, 0x00])); // close 프레임(페이로드 없음)
    } catch { /* 이미 끊긴 소켓이면 무시 */ }
    this.socket.destroy();
    this._closed = true;
  }

  _onData(chunk) {
    this._recvBuf = this._recvBuf.length ? Buffer.concat([this._recvBuf, chunk]) : chunk;
    // 버퍼 안에 완결된 프레임이 있는 만큼 계속 소비한다(한 번의 'data' 이벤트에 여러
    // 프레임이 같이 올 수도, 하나의 프레임이 여러 'data' 이벤트로 쪼개져 올 수도 있음).
    for (;;) {
      const frame = this._tryParseFrame(this._recvBuf);
      if (!frame) return; // 아직 완결된 프레임이 안 옴 - 다음 data 이벤트까지 대기
      this._recvBuf = this._recvBuf.slice(frame.totalLength);
      this._handleFrame(frame);
    }
  }

  // 완결된 프레임 하나를 파싱해서 돌려주거나(더 필요한 바이트가 없으면), 아직 데이터가
  // 모자라면 null을 돌려준다(서버->클라이언트 프레임은 마스킹 안 됨 - RFC6455 규칙).
  _tryParseFrame(buf) {
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const b1 = buf[1];
    const masked = (b1 & 0x80) !== 0; // 서버 프레임은 항상 0이어야 정상이지만, 값 자체는 읽어만 둠
    let payloadLen = b1 & 0x7f;
    let offset = 2;
    if (payloadLen === 126) {
      if (buf.length < offset + 2) return null;
      payloadLen = buf.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (buf.length < offset + 8) return null;
      // 상위 32비트는 무시(CDP 메시지 크기에서 4GB를 넘길 일이 없음) - readUInt32BE만 사용.
      payloadLen = buf.readUInt32BE(offset + 4);
      offset += 8;
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      maskKey = buf.slice(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + payloadLen) return null;
    let payload = buf.slice(offset, offset + payloadLen);
    if (masked) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }
    return { fin, opcode, payload, totalLength: offset + payloadLen };
  }

  _handleFrame(frame) {
    if (frame.opcode === 0x8) { // close
      this.close();
      return;
    }
    if (frame.opcode === 0x9) { // ping -> pong 응답
      this._sendPong(frame.payload);
      return;
    }
    if (frame.opcode === 0xa) return; // pong - 응답 대기 중인 게 없으므로 그냥 무시

    // 0x0(continuation)/0x1(text)/0x2(binary) - CDP는 전부 텍스트(JSON)만 쓰지만
    // 조각(fragmentation)은 프로토콜상 언제든 가능하므로 일반적으로 처리한다.
    if (frame.opcode !== 0x0) this._fragmentOpcode = frame.opcode;
    this._fragments.push(frame.payload);
    if (!frame.fin) return; // 아직 이어지는 조각이 더 있음

    const full = Buffer.concat(this._fragments);
    this._fragments = [];
    this._fragmentOpcode = null;
    this.emit("message", full.toString("utf8"));
  }

  _sendPong(payload) {
    if (this._closed) return;
    const maskKey = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ maskKey[i % 4];
    const lenByte = payload.length < 126 ? payload.length : 126; // ping/pong 페이로드는 CDP에서 관례상 항상 작음(<126)
    this.socket.write(Buffer.concat([Buffer.from([0x8a, 0x80 | lenByte]), maskKey, masked]));
  }
}

module.exports = { CdpSocket };
