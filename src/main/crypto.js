'use strict';
/**
 * 密码加密：AES-256-GCM + 本地密钥文件
 * 不用 safeStorage 的原因：Electron 在 Windows 上的 safeStorage 与"应用身份/路径"绑定，
 * 程序换目录或升级后就解不开旧密文，会导致每次更新都要重填密码。
 * 这里把密钥放在 userData（当前用户目录），跨版本稳定可用。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dataDir } = require('../shared/paths');

const PREFIX = 'aes1:';
const KEY_FILE = () => path.join(dataDir(), 'secret.key');

let cachedKey = null;

function getKey() {
  if (cachedKey) return cachedKey;
  const file = KEY_FILE();
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) {
      cachedKey = buf;
      return cachedKey;
    }
  } catch {
    /* 生成新密钥 */
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
  cachedKey = key;
  return key;
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ct]).toString('base64');
}

/**
 * 解密：优先新格式；旧密文（safeStorage）会自动尝试一次
 * @returns {{value:string, legacy:boolean}|null}
 */
function decrypt(payload) {
  if (!payload) return null;
  const s = String(payload);
  if (s.startsWith(PREFIX)) {
    try {
      const buf = Buffer.from(s.slice(PREFIX.length), 'base64');
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const ct = buf.subarray(28);
      const d = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
      d.setAuthTag(tag);
      return { value: Buffer.concat([d.update(ct), d.final()]).toString('utf8'), legacy: false };
    } catch {
      return null;
    }
  }
  // 旧格式：safeStorage（可能因程序路径变化而失败）
  try {
    const { safeStorage } = require('electron');
    if (safeStorage.isEncryptionAvailable()) {
      return { value: safeStorage.decryptString(Buffer.from(s, 'base64')), legacy: true };
    }
  } catch {
    /* ignore */
  }
  // 更旧的兜底：base64 明文
  try {
    const v = Buffer.from(s, 'base64').toString('utf8');
    if (v && /^[\x20-\x7e\u4e00-\u9fa5]{1,128}$/.test(v)) return { value: v, legacy: true };
  } catch {
    /* ignore */
  }
  return null;
}

module.exports = { encrypt, decrypt, PREFIX };
