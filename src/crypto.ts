export type CipherPayload = {
  iv: string
  data: string
}

export type DerivedKey = {
  key: CryptoKey
  salt: string
  iterations: number
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export const DEFAULT_KDF_ITERATIONS = 250_000

export function randomId(length = 18) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(length))

  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')
}

export function randomBase64(byteLength: number) {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(byteLength)))
}

export async function derivePasswordKey(
  password: string,
  salt = randomBase64(16),
  iterations = DEFAULT_KDF_ITERATIONS,
): Promise<DerivedKey> {
  const importedKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  )

  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(base64ToBytes(salt)),
      iterations,
      hash: 'SHA-256',
    },
    importedKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )

  return { key, salt, iterations }
}

export async function encryptBytes(
  bytes: Uint8Array,
  key: CryptoKey,
): Promise<CipherPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(bytes),
  )

  return {
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(encrypted)),
  }
}

export async function decryptBytes(
  payload: CipherPayload,
  key: CryptoKey,
): Promise<Uint8Array> {
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(base64ToBytes(payload.iv)) },
    key,
    toArrayBuffer(base64ToBytes(payload.data)),
  )

  return new Uint8Array(decrypted)
}

export async function encryptJson<T>(value: T, key: CryptoKey) {
  return encryptBytes(textEncoder.encode(JSON.stringify(value)), key)
}

export async function decryptJson<T>(payload: CipherPayload, key: CryptoKey) {
  const bytes = await decryptBytes(payload, key)

  return JSON.parse(textDecoder.decode(bytes)) as T
}

export function encodeText(value: string) {
  return textEncoder.encode(value)
}

export function decodeText(value: Uint8Array) {
  return textDecoder.decode(value)
}

export function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const batchSize = 0x8000

  for (let index = 0; index < bytes.length; index += batchSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + batchSize))
  }

  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }

  return bytes
}

function toArrayBuffer(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength)

  copy.set(bytes)
  return copy.buffer
}
