// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/functions/send-feedback/smtp.js 生成，请勿手改
"use strict";

// cloudbase/functions/send-feedback/smtp.js
var SmtpError = class extends Error {
};
var LineReader = class {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.err = null;
    this.pending = [];
    socket.on("data", (c) => {
      this.buf = Buffer.concat([this.buf, c]);
      this._pump();
    });
    const done = () => {
      this.ended = true;
      this._pump();
    };
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", (e) => {
      this.err = e;
      this._pump();
    });
  }
  _pump() {
    while (this.pending.length) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) {
        const s = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 2);
        this.pending.shift().resolve(s);
        continue;
      }
      if (this.err) {
        this.pending.shift().reject(this.err);
        continue;
      }
      if (this.ended) {
        if (this.buf.length) {
          const s = this.buf.toString("utf8");
          this.buf = Buffer.alloc(0);
          this.pending.shift().resolve(s);
          continue;
        }
        this.pending.shift().reject(new SmtpError("SMTP connection closed"));
        continue;
      }
      break;
    }
  }
  line() {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this._pump();
    });
  }
};
function b64(s) {
  return Buffer.from(s, "utf8").toString("base64");
}
function wrapBase64(s) {
  return (s.match(/.{1,76}/g) || []).join("\r\n");
}
var crypto = require("crypto");
function buildMime(subject, body, from, to, replyTo, messageIdDomain) {
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${(/* @__PURE__ */ new Date()).toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${messageIdDomain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64"
  ];
  if (replyTo) headers.push(`Reply-To: ${replyTo}`);
  return headers.join("\r\n") + "\r\n\r\n" + wrapBase64(b64(body)) + "\r\n";
}
function withTimeout(p, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new SmtpError(`${label} timeout after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
var SmtpSession = class {
  constructor(opts) {
    this.host = opts.host;
    this.port = opts.port;
    this.user = opts.user;
    this.pass = opts.pass;
    this.socket = null;
    this.reader = null;
  }
  async connect() {
    const tls = require("tls");
    this.socket = tls.connect({ host: this.host, port: this.port, servername: this.host });
    await new Promise((resolve, reject) => {
      this.socket.once("secureConnect", resolve);
      this.socket.once("error", reject);
    });
    this.reader = new LineReader(this.socket);
    await this.readReply();
    await this.cmd("EHLO ulink.ren", [250]);
    await this.auth();
  }
  async readReply() {
    const lines = [];
    let line = await this.reader.line();
    lines.push(line);
    while (/^\d{3}-/.test(line)) {
      line = await this.reader.line();
      lines.push(line);
    }
    return { code: Number(line.slice(0, 3)), text: lines.join(" ") };
  }
  send(raw) {
    this.socket.write(raw);
  }
  async cmd(raw, ok) {
    this.send(raw + "\r\n");
    const r = await this.readReply();
    if (!ok.includes(r.code)) throw new SmtpError(raw.slice(0, 30) + " -> " + r.code + " " + r.text);
    return r.text;
  }
  /** 先试 AUTH PLAIN，不被接受则回退 AUTH LOGIN */
  async auth() {
    this.send("AUTH PLAIN " + b64("\0" + this.user + "\0" + this.pass) + "\r\n");
    const r = await this.readReply();
    if (r.code === 235) return;
    await this.cmd("AUTH LOGIN", [334]);
    await this.cmd(b64(this.user), [334]);
    await this.cmd(b64(this.pass), [235]);
  }
  async sendMail(from, to, mime) {
    await this.cmd("MAIL FROM:<" + from + ">", [250]);
    await this.cmd("RCPT TO:<" + to + ">", [250, 251]);
    await this.cmd("DATA", [354]);
    this.send(mime.replace(/\r\n\./g, "\r\n..") + "\r\n.\r\n");
    const done = await this.readReply();
    if (done.code !== 250) throw new SmtpError("DATA -> " + done.code + " " + done.text);
  }
  async quit() {
    try {
      await this.cmd("QUIT", [221]);
    } catch (e) {
    }
  }
  close() {
    try {
      if (this.socket) this.socket.destroy();
    } catch (e) {
    }
  }
};
module.exports = { SmtpError, SmtpSession, buildMime, withTimeout, b64 };
