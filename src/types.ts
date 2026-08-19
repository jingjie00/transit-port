import type { CipherPayload } from './crypto'

export type TransferKind = 'text' | 'file'
export type TransferTransport = 'stored' | 'webrtc'

export type PublicRoomMeta = {
  version: 2
  name: string
  createdAt: number
  updatedAt: number
  expiresAt: number
  salt: string
  iterations: number
}

export type PublicItemMeta = {
  version: 1
  transport: TransferTransport
  status: 'uploading' | 'ready' | 'waiting' | 'complete' | 'failed'
  createdAt: number
  totalChunks?: number
  size?: number
}

export type PrivateManifest = {
  version: 1
  transport: TransferTransport
  kind: TransferKind
  name: string
  mime: string
  size: number
  createdAt: number
}

export type TransferItem = {
  meta: PublicItemMeta
  manifest: CipherPayload
  chunks?: Record<string, CipherPayload>
}

export type TransferRoom = {
  meta: PublicRoomMeta
  check: CipherPayload
  items?: Record<string, TransferItem>
}

export type ReceiveResult = {
  kind: TransferKind
  name: string
  mime: string
  size: number
  text?: string
  url?: string
}
