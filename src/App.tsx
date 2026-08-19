import {
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  Check,
  Clipboard,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  Image as ImageIcon,
  KeyRound,
  Link2,
  List,
  Lock,
  LogOut,
  Plus,
  RadioTower,
  ShieldCheck,
  Trash2,
  Upload,
  Wifi,
} from 'lucide-react'
import {
  get,
  onChildAdded,
  onValue,
  ref,
  remove,
  set,
  update,
} from 'firebase/database'
import './App.css'
import {
  decryptBytes,
  decryptJson,
  derivePasswordKey,
  encodeText,
  encryptBytes,
  encryptJson,
  randomId,
  type CipherPayload,
} from './crypto'
import { getFirebaseDatabase, isFirebaseConfigured } from './firebase'
import type {
  PrivateManifest,
  PublicItemMeta,
  PublicRoomMeta,
  ReceiveResult,
  TransferItem,
  TransferKind,
  TransferRoom,
  TransferTransport,
} from './types'

const STORED_CHUNK_SIZE = 48 * 1024
const WEBRTC_CHUNK_SIZE = 32 * 1024
const MAX_STORED_BYTES = 20 * 1024 * 1024
const TEXT_PREVIEW_LIMIT = 2000
const PORT_IDLE_MS = 60 * 60 * 1000
const PUBLIC_ROOM_ID = 'public'
const PUBLIC_ROOM_NAME = 'Public'
const PUBLIC_ROOM_PASSWORD = 'transit-port-public'
const rtcConfig: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
}

type StatusTone = 'idle' | 'good' | 'warn' | 'bad'

type SessionKey = {
  key: CryptoKey
  salt: string
  iterations: number
}

type SessionItem = PrivateManifest & {
  id: string
  status: PublicItemMeta['status']
  progress: number
  totalChunks: number
}

type LocalLiveSource = {
  manifest: PrivateManifest
  payload: Uint8Array
}

type PublicSession = {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  expiresAt: number
  itemCount: number
  isPublic?: boolean
}

type RawSessionDirectory = Record<
  string,
  {
    name?: string
    createdAt?: number
    updatedAt?: number
    expiresAt?: number
    itemCount?: number
  }
> | null

function App() {
  const [sessionName, setSessionName] = useState(() => createDefaultSessionName())
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [pendingJoinSession, setPendingJoinSession] =
    useState<PublicSession | null>(null)
  const [joinPassword, setJoinPassword] = useState('')
  const [showJoinPassword, setShowJoinPassword] = useState(false)
  const [sessions, setSessions] = useState<PublicSession[]>([])
  const [currentTime, setCurrentTime] = useState(() => getCurrentTime())
  const [activeRoom, setActiveRoom] = useState('')
  const [activeRoomName, setActiveRoomName] = useState('')
  const [sessionStatus, setSessionStatus] = useState(
    'Create a named session, or open one from the list.',
  )
  const [sessionTone, setSessionTone] = useState<StatusTone>('idle')
  const [sessionProgress, setSessionProgress] = useState(0)

  const [transport, setTransport] = useState<TransferTransport>('stored')
  const [kind, setKind] = useState<TransferKind>('text')
  const [textValue, setTextValue] = useState('')
  const [fileValue, setFileValue] = useState<File | null>(null)
  const [filePreviewUrl, setFilePreviewUrl] = useState('')
  const [fileInputVersion, setFileInputVersion] = useState(0)
  const [isFileDragging, setIsFileDragging] = useState(false)

  const [serverItems, setServerItems] = useState<SessionItem[]>([])
  const [localItemIds, setLocalItemIds] = useState<Set<string>>(() => new Set())
  const [receiverItemIds, setReceiverItemIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [results, setResults] = useState<Record<string, ReceiveResult>>({})
  const [expandedTextIds, setExpandedTextIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [copiedItemId, setCopiedItemId] = useState('')

  const sessionKeyRef = useRef<SessionKey | null>(null)
  const roomUnsubscribeRef = useRef<(() => void) | null>(null)
  const joinPasswordInputRef = useRef<HTMLInputElement | null>(null)
  const filePreviewUrlRef = useRef('')
  const rtcCleanupsRef = useRef<Map<string, () => void>>(new Map())
  const receiveUrlsRef = useRef<Map<string, string>>(new Map())
  const itemProgressRef = useRef<Map<string, number>>(new Map())
  const localLiveSourcesRef = useRef<Map<string, LocalLiveSource>>(new Map())
  const localItemIdsRef = useRef<Set<string>>(new Set())
  const receiverItemIdsRef = useRef<Set<string>>(new Set())
  const rawSessionsRef = useRef<RawSessionDirectory>(null)
  const sessionNameTouchedRef = useRef(false)

  const selectedSize = useMemo(() => {
    if (kind === 'text') return encodeText(textValue).byteLength
    return fileValue?.size ?? 0
  }, [fileValue, kind, textValue])

  const selectFile = useCallback(
    (file: File, source: 'chosen' | 'dropped' | 'pasted') => {
      setKind('file')
      setFileValue(file)
      setIsFileDragging(false)
      setFileInputVersion((current) => current + 1)

      if (filePreviewUrlRef.current) {
        URL.revokeObjectURL(filePreviewUrlRef.current)
      }

      const previewUrl = file.type.startsWith('image/')
        ? URL.createObjectURL(file)
        : ''

      filePreviewUrlRef.current = previewUrl
      setFilePreviewUrl(previewUrl)
      setSessionTone('good')
      setSessionStatus(
        `${source === 'pasted' ? 'Image pasted' : 'File selected'}: ${
          file.name
        }`,
      )
    },
    [],
  )

  const handleWindowPaste = useCallback(
    (event: globalThis.ClipboardEvent) => {
      if (!activeRoom || kind !== 'file') return

      const file = getFileFromClipboard(event)

      if (!file) return

      event.preventDefault()
      selectFile(file, 'pasted')
    },
    [activeRoom, kind, selectFile],
  )

  useEffect(() => {
    const receiveUrls = receiveUrlsRef.current
    const rtcCleanups = rtcCleanupsRef.current
    const unsubscribeSessions = isFirebaseConfigured
      ? onValue(ref(getFirebaseDatabase(), 'sessions'), (snapshot) => {
          rawSessionsRef.current = snapshot.val()
          loadSessionDirectory(rawSessionsRef.current)
        })
      : undefined
    const expireTimer = window.setInterval(() => {
      loadSessionDirectory(rawSessionsRef.current)
    }, 60_000)
    const clockTimer = window.setInterval(() => {
      setCurrentTime(getCurrentTime())
    }, 1000)

    return () => {
      stopAllRtc(rtcCleanups)
      window.clearInterval(expireTimer)
      window.clearInterval(clockTimer)
      unsubscribeSessions?.()
      roomUnsubscribeRef.current?.()
      if (filePreviewUrlRef.current) URL.revokeObjectURL(filePreviewUrlRef.current)
      revokeAllUrls(receiveUrls)
    }
  }, [])

  useEffect(() => {
    if (!pendingJoinSession) return

    joinPasswordInputRef.current?.focus()
  }, [pendingJoinSession])

  useEffect(() => {
    window.addEventListener('paste', handleWindowPaste)

    return () => window.removeEventListener('paste', handleWindowPaste)
  }, [handleWindowPaste])

  function loadSessionDirectory(
    rawSessions: RawSessionDirectory,
  ) {
    const now = getCurrentTime()
    const seen = new Set<string>()
    const mappedSessions = Object.entries(rawSessions ?? {})
      .map(([id, room]) => ({
        id,
        name: room.name || id,
        createdAt: room.createdAt ?? 0,
        updatedAt: room.updatedAt ?? room.createdAt ?? 0,
        expiresAt: room.expiresAt ?? 0,
        itemCount: room.itemCount ?? 0,
        isPublic: id === PUBLIC_ROOM_ID,
      }))
      .filter((session) => {
        const key = slugifySessionName(session.name || session.id)
        const inactiveAt = session.updatedAt + PORT_IDLE_MS

        if (
          (!session.isPublic &&
            (session.expiresAt <= now || inactiveAt <= now)) ||
          seen.has(key)
        ) {
          return false
        }

        seen.add(key)
        return true
      })
    const publicSession = mappedSessions.find(
      (session) => session.id === PUBLIC_ROOM_ID,
    ) ?? {
      id: PUBLIC_ROOM_ID,
      name: PUBLIC_ROOM_NAME,
      createdAt: now,
      updatedAt: now,
      expiresAt: Number.MAX_SAFE_INTEGER,
      itemCount: 0,
      isPublic: true,
    }
    const nextSessions = [
      publicSession,
      ...mappedSessions
        .filter((session) => session.id !== PUBLIC_ROOM_ID)
        .sort((left, right) => right.updatedAt - left.updatedAt),
    ]

    setSessions(nextSessions)

    if (!sessionKeyRef.current && !sessionNameTouchedRef.current) {
      setSessionName(createDefaultSessionName(nextSessions))
    }
  }

  async function createSession() {
    if (!isFirebaseConfigured) {
      setSessionTone('bad')
      setSessionStatus('Firebase is not configured yet.')
      return
    }

    if (!password.trim()) {
      setSessionTone('bad')
      setSessionStatus('Set a session password first.')
      return
    }

    const displayName = sessionName.trim()
    const roomId = slugifySessionName(displayName)

    if (!displayName || !roomId) {
      setSessionTone('bad')
      setSessionStatus('Enter a session name first.')
      return
    }

    if (roomId === PUBLIC_ROOM_ID) {
      setSessionTone('bad')
      setSessionStatus('Public is already available below.')
      return
    }

    try {
      const db = getFirebaseDatabase()
      const existing = await get(ref(db, `rooms/${roomId}`))

      if (existing.exists()) {
        if (!sessionNameTouchedRef.current) {
          setSessionName(createDefaultSessionName(sessions))
          setSessionTone('warn')
          setSessionStatus('Generated a fresh session name.')
          return
        }

        setSessionTone('bad')
        setSessionStatus('That session name already exists.')
        return
      }

      leaveLocalSession()

      const createdAt = getCurrentTime()
      const keyPackage = await derivePasswordKey(password)
      const check = await encryptJson({ ok: true, createdAt }, keyPackage.key)
      const meta: PublicRoomMeta = {
        version: 2,
        name: displayName,
        createdAt,
        updatedAt: createdAt,
        expiresAt: createdAt + PORT_IDLE_MS,
        salt: keyPackage.salt,
        iterations: keyPackage.iterations,
      }

      await set(ref(db, `rooms/${roomId}`), {
        meta,
        check,
      } satisfies TransferRoom)
      await set(ref(db, `sessions/${roomId}`), {
        name: displayName,
        createdAt,
        updatedAt: createdAt,
        expiresAt: meta.expiresAt,
        itemCount: 0,
      })

      activateSession(roomId, displayName, keyPackage)
      setPendingJoinSession(null)
      setJoinPassword('')
      setSessionName(displayName)
      setSessionTone('good')
      setSessionStatus('Session created. Add local items below.')
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  function requestSessionOpen(session: PublicSession) {
    setSessionName(session.name)

    if (session.id === PUBLIC_ROOM_ID) {
      setPendingJoinSession(null)
      setJoinPassword('')
      void enterSession(session.id)
      return
    }

    setPendingJoinSession(session)
    setJoinPassword('')
    setShowJoinPassword(false)
    setSessionTone('warn')
    setSessionStatus(`Enter password for ${session.name}.`)
  }

  function submitPendingJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (!pendingJoinSession) return

    const sessionPassword = joinPassword.trim()

    if (!sessionPassword) {
      setSessionTone('warn')
      setSessionStatus('Enter a password to open that port.')
      return
    }

    void enterSession(pendingJoinSession.id, sessionPassword)
  }

  async function enterSession(
    roomId = slugifySessionName(sessionName),
    passwordOverride = password,
  ) {
    if (!isFirebaseConfigured) {
      setSessionTone('bad')
      setSessionStatus('Firebase is not configured yet.')
      return
    }

    if (roomId === PUBLIC_ROOM_ID) {
      await enterPublicSession()
      return
    }

    if (!roomId || !passwordOverride.trim()) {
      setSessionTone('bad')
      setSessionStatus('Choose a session and enter its password.')
      return
    }

    try {
      const db = getFirebaseDatabase()
      const snapshot = await get(ref(db, `rooms/${roomId}`))

      if (!snapshot.exists()) {
        setSessionTone('bad')
        setSessionStatus('Session not found or expired.')
        return
      }

      const room = snapshot.val() as TransferRoom

      if (!room.meta || room.meta.version !== 2 || !room.check) {
        setSessionTone('bad')
        setSessionStatus('This session uses an older format.')
        return
      }

      const now = getCurrentTime()

      if (room.meta.expiresAt < now || room.meta.updatedAt + PORT_IDLE_MS < now) {
        setSessionTone('bad')
        setSessionStatus('This port has been deactivated.')
        return
      }

      const keyPackage = await derivePasswordKey(
        passwordOverride,
        room.meta.salt,
        room.meta.iterations,
      )

      try {
        await decryptJson<{ ok: boolean }>(room.check, keyPackage.key)
      } catch {
        setSessionTone('bad')
        setSessionStatus('Password is incorrect.')
        return
      }

      await touchSession(roomId, Object.keys(room.items ?? {}).length)
      leaveLocalSession()
      activateSession(roomId, room.meta.name || roomId, keyPackage)
      setPendingJoinSession(null)
      setJoinPassword('')
      setSessionName(room.meta.name || roomId)
      setPassword(passwordOverride)
      setSessionTone('good')
      setSessionStatus('Session opened. Server items are listed below.')
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function enterPublicSession() {
    try {
      const keyPackage = await ensurePublicSession()

      await prunePublicContent()
      leaveLocalSession()
      activateSession(PUBLIC_ROOM_ID, PUBLIC_ROOM_NAME, keyPackage)
      setPendingJoinSession(null)
      setJoinPassword('')
      setSessionName(PUBLIC_ROOM_NAME)
      setPassword('')
      setSessionTone('good')
      setSessionStatus('Public port opened.')
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function ensurePublicSession() {
    const db = getFirebaseDatabase()
    const snapshot = await get(ref(db, `rooms/${PUBLIC_ROOM_ID}`))

    if (snapshot.exists()) {
      const room = snapshot.val() as TransferRoom

      if (room.meta?.salt && room.meta?.iterations && room.check) {
        const keyPackage = await derivePasswordKey(
          PUBLIC_ROOM_PASSWORD,
          room.meta.salt,
          room.meta.iterations,
        )

        try {
          await decryptJson<{ ok: boolean }>(room.check, keyPackage.key)
          return keyPackage
        } catch {
          await remove(ref(db, `rooms/${PUBLIC_ROOM_ID}`))
        }
      }
    }

    const createdAt = getCurrentTime()
    const keyPackage = await derivePasswordKey(PUBLIC_ROOM_PASSWORD)
    const check = await encryptJson({ ok: true, createdAt }, keyPackage.key)
    const meta: PublicRoomMeta = {
      version: 2,
      name: PUBLIC_ROOM_NAME,
      createdAt,
      updatedAt: createdAt,
      expiresAt: createdAt + PORT_IDLE_MS,
      salt: keyPackage.salt,
      iterations: keyPackage.iterations,
    }

    await set(ref(db, `rooms/${PUBLIC_ROOM_ID}`), {
      meta,
      check,
    } satisfies TransferRoom)
    await set(ref(db, `sessions/${PUBLIC_ROOM_ID}`), {
      name: PUBLIC_ROOM_NAME,
      createdAt,
      updatedAt: createdAt,
      expiresAt: createdAt + PORT_IDLE_MS,
      itemCount: 0,
    })

    return keyPackage
  }

  function activateSession(
    roomId: string,
    displayName: string,
    keyPackage: SessionKey,
  ) {
    sessionKeyRef.current = keyPackage
    setActiveRoom(roomId)
    setActiveRoomName(displayName)
    setSessionProgress(0)

    roomUnsubscribeRef.current?.()
    roomUnsubscribeRef.current = onValue(
      ref(getFirebaseDatabase(), `rooms/${roomId}/items`),
      (snapshot) => {
        void loadServerItems(snapshot.val(), keyPackage.key, roomId)
      },
    )
  }

  async function loadServerItems(
    rawItems: Record<string, TransferItem> | null,
    key: CryptoKey,
    roomId: string,
  ) {
    const entries = Object.entries(rawItems ?? {})
    const decryptedItems: SessionItem[] = []
    const now = getCurrentTime()

    for (const [id, item] of entries) {
      if (!item.manifest) continue

      if (
        roomId === PUBLIC_ROOM_ID &&
        item.meta.createdAt + PORT_IDLE_MS <= now
      ) {
        void remove(ref(getFirebaseDatabase(), `rooms/${roomId}/items/${id}`))
        continue
      }

      try {
        const manifest = await decryptJson<PrivateManifest>(item.manifest, key)
        const isLocalLive = localItemIdsRef.current.has(id)
        const isReceiverLive = receiverItemIdsRef.current.has(id)

        if (
          manifest.transport === 'webrtc' &&
          !isLocalLive &&
          !isReceiverLive &&
          item.meta.status !== 'waiting'
        ) {
          continue
        }

        decryptedItems.push({
          ...manifest,
          id,
          status: item.meta.status,
          progress: itemProgressRef.current.get(id) ?? 0,
          totalChunks: item.meta.totalChunks ?? 0,
        })
      } catch {
        decryptedItems.push({
          id,
          version: 1,
          transport: item.meta.transport,
          kind: 'file',
          name: 'Encrypted item',
          mime: 'application/octet-stream',
          size: item.meta.size ?? 0,
          createdAt: item.meta.createdAt,
          status: 'failed',
          progress: 0,
          totalChunks: item.meta.totalChunks ?? 0,
        })
      }
    }

    decryptedItems.sort((left, right) => left.createdAt - right.createdAt)
    setServerItems(decryptedItems)

    if (roomId === PUBLIC_ROOM_ID) {
      void update(ref(getFirebaseDatabase(), `sessions/${PUBLIC_ROOM_ID}`), {
        name: PUBLIC_ROOM_NAME,
        updatedAt: now,
        expiresAt: now + PORT_IDLE_MS,
        itemCount: decryptedItems.length,
      })
    }

    if (activeRoom || entries.length) {
      setSessionStatus(
        decryptedItems.length
          ? `${decryptedItems.length} item${
              decryptedItems.length === 1 ? '' : 's'
            } already in server.`
          : 'Session is empty. Add something from local here.',
      )
    }
  }

  async function addLocalItem() {
    if (!activeRoom || !sessionKeyRef.current) {
      setSessionTone('bad')
      setSessionStatus('Create or enter a session first.')
      return
    }

    if (kind === 'text' && !textValue.trim()) {
      setSessionTone('bad')
      setSessionStatus('Type some text before adding.')
      return
    }

    if (kind === 'file' && !fileValue) {
      setSessionTone('bad')
      setSessionStatus('Choose a file before adding.')
      return
    }

    if (transport === 'stored' && selectedSize > MAX_STORED_BYTES) {
      setSessionTone('bad')
      setSessionStatus(
        `Firebase temp items are capped at ${formatBytes(
          MAX_STORED_BYTES,
        )}. Use WebRTC live for larger files.`,
      )
      return
    }

    try {
      if (transport === 'stored') {
        await uploadStoredItem(activeRoom, sessionKeyRef.current.key)
      } else {
        await createWebRtcItem(activeRoom, sessionKeyRef.current.key)
      }
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function uploadStoredItem(roomId: string, key: CryptoKey) {
    setSessionProgress(2)
    setSessionTone('idle')
    setSessionStatus('Encrypting local item for server storage...')

    const db = getFirebaseDatabase()
    const itemId = randomId(12)
    const createdAt = getCurrentTime()
    const payload = await getPayloadBytes()
    const manifest = createManifest('stored', payload.byteLength, createdAt)
    const encryptedManifest = await encryptJson(manifest, key)
    const totalChunks = Math.max(
      1,
      Math.ceil(payload.byteLength / STORED_CHUNK_SIZE),
    )
    const meta: PublicItemMeta = {
      version: 1,
      transport: 'stored',
      status: 'uploading',
      createdAt,
      totalChunks,
      size: payload.byteLength,
    }

    markLocalItem(itemId)
    await set(ref(db, `rooms/${roomId}/items/${itemId}`), {
      meta,
      manifest: encryptedManifest,
    } satisfies TransferItem)

    for (let index = 0; index < totalChunks; index += 1) {
      const start = index * STORED_CHUNK_SIZE
      const chunk = payload.subarray(start, start + STORED_CHUNK_SIZE)
      const encryptedChunk = await encryptBytes(chunk, key)
      const progress = Math.round(((index + 1) / totalChunks) * 100)

      await set(
        ref(db, `rooms/${roomId}/items/${itemId}/chunks/${index}`),
        encryptedChunk,
      )
      setItemProgress(itemId, progress)
      setSessionProgress(progress)
    }

    await update(ref(db, `rooms/${roomId}/items/${itemId}/meta`), {
      status: 'ready',
    })
    await touchSession(roomId, serverItems.length + 1)
    setItemProgress(itemId, 100)
    showLocalImageResult(itemId, manifest, payload)
    resetPayloadInput()
    setSessionTone('good')
    setSessionStatus('Local item is now encrypted and stored on server.')
  }

  async function createWebRtcItem(roomId: string, key: CryptoKey) {
    setSessionProgress(0)
    setSessionTone('idle')
    setSessionStatus('Publishing a live local item...')

    const db = getFirebaseDatabase()
    const itemId = randomId(12)
    const createdAt = getCurrentTime()
    const payload = await getPayloadBytes()
    const manifest = createManifest('webrtc', payload.byteLength, createdAt)
    const encryptedManifest = await encryptJson(manifest, key)
    const totalChunks = Math.max(
      1,
      Math.ceil(payload.byteLength / WEBRTC_CHUNK_SIZE),
    )

    markLocalItem(itemId)
    localLiveSourcesRef.current.set(itemId, { manifest, payload })

    await set(ref(db, `rooms/${roomId}/items/${itemId}`), {
      meta: {
        version: 1,
        transport: 'webrtc',
        status: 'waiting',
        createdAt,
        totalChunks,
        size: payload.byteLength,
      } satisfies PublicItemMeta,
      manifest: encryptedManifest,
    } satisfies TransferItem)

    await publishLiveOffer(roomId, itemId, payload, key)
    await touchSession(roomId, serverItems.length + 1)
    showLocalImageResult(itemId, manifest, payload)
    resetPayloadInput()
    setSessionTone('warn')
    setSessionStatus('Live item is listed on server, but hosted locally here.')
  }

  async function publishLiveOffer(
    roomId: string,
    itemId: string,
    payload: Uint8Array,
    key: CryptoKey,
  ) {
    const db = getFirebaseDatabase()
    const pc = new RTCPeerConnection(rtcConfig)
    const channel = pc.createDataChannel('transfer', { ordered: true })
    const cleanupFns: Array<() => void> = []

    rtcCleanupsRef.current.get(itemId)?.()
    rtcCleanupsRef.current.set(itemId, () => {
      cleanupFns.forEach((cleanup) => cleanup())
      pc.close()
    })

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        void set(
          ref(
            db,
            `rooms/${roomId}/items/${itemId}/signal/senderCandidates/${randomId(
              10,
            )}`,
          ),
          event.candidate.toJSON(),
        )
      }
    }

    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = 1_000_000
    channel.onopen = () => {
      setSessionTone('idle')
      setSessionStatus('Live peer connected. Sending encrypted local item...')
      void sendEncryptedOverChannel(channel, payload, key, (progress) => {
        setItemProgress(itemId, progress)
        setSessionProgress(progress)
      })
        .then(() => {
          setItemProgress(itemId, 100)
          setSessionTone('good')
          setSessionStatus('Live item completed.')
          void update(ref(db, `rooms/${roomId}/items/${itemId}/meta`), {
            status: 'complete',
          })
        })
        .catch((error) => {
          setSessionTone('bad')
          setSessionStatus(getErrorMessage(error))
          void update(ref(db, `rooms/${roomId}/items/${itemId}/meta`), {
            status: 'failed',
          })
        })
    }

    setItemProgress(itemId, 0)
    await remove(ref(db, `rooms/${roomId}/items/${itemId}/signal`))
    await update(ref(db, `rooms/${roomId}/items/${itemId}/meta`), {
      status: 'waiting',
    })

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await set(ref(db, `rooms/${roomId}/items/${itemId}/signal/offer`), {
      type: offer.type,
      sdp: offer.sdp,
    })

    const unsubscribeAnswer = onValue(
      ref(db, `rooms/${roomId}/items/${itemId}/signal/answer`),
      (snapshot) => {
        const answer = snapshot.val() as RTCSessionDescriptionInit | null

        if (answer && !pc.currentRemoteDescription) {
          void pc.setRemoteDescription(answer)
        }
      },
    )
    cleanupFns.push(unsubscribeAnswer)

    const unsubscribeCandidates = onChildAdded(
      ref(db, `rooms/${roomId}/items/${itemId}/signal/receiverCandidates`),
      (snapshot) => {
        const candidate = snapshot.val() as RTCIceCandidateInit | null

        if (candidate) void pc.addIceCandidate(candidate)
      },
    )
    cleanupFns.push(unsubscribeCandidates)
  }

  async function reliveLiveItem(item: SessionItem) {
    if (!activeRoom || !sessionKeyRef.current) return

    const source = localLiveSourcesRef.current.get(item.id)

    if (!source) {
      setSessionTone('warn')
      setSessionStatus('This live item is no longer available in this browser.')
      return
    }

    try {
      setSessionProgress(0)
      setSessionTone('idle')
      setSessionStatus(`Reliving ${item.name}...`)
      await publishLiveOffer(
        activeRoom,
        item.id,
        source.payload,
        sessionKeyRef.current.key,
      )
      await touchSession(activeRoom, serverItems.length)
      showLocalImageResult(item.id, source.manifest, source.payload)
      setSessionTone('warn')
      setSessionStatus(`${item.name} is live again.`)
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function openStoredItem(item: SessionItem) {
    if (!activeRoom || !sessionKeyRef.current) return

    if (item.status === 'uploading') {
      setSessionTone('warn')
      setSessionStatus(`${item.name} is still uploading to server.`)
      return
    }

    try {
      setSessionTone('idle')
      setSessionStatus(`Opening ${item.name} from server...`)
      setSessionProgress(0)
      setItemProgress(item.id, 0)

      const db = getFirebaseDatabase()
      const totalChunks = item.totalChunks
      const chunks: Uint8Array[] = []

      for (let index = 0; index < totalChunks; index += 1) {
        const snapshot = await get(
          ref(db, `rooms/${activeRoom}/items/${item.id}/chunks/${index}`),
        )

        if (!snapshot.exists()) {
          throw new Error(`Missing chunk ${index + 1} of ${totalChunks}.`)
        }

        const chunk = await decryptBytes(
          snapshot.val() as CipherPayload,
          sessionKeyRef.current.key,
        )
        const progress = Math.round(((index + 1) / totalChunks) * 100)

        chunks.push(chunk)
        setItemProgress(item.id, progress)
        setSessionProgress(progress)
      }

      completeReceive(item, chunks)
      await touchSession(activeRoom, serverItems.length)
      setSessionTone('good')
      setSessionStatus(`${item.name} decrypted from server.`)
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function openLiveItem(item: SessionItem) {
    if (!activeRoom || !sessionKeyRef.current) return

    if (localItemIdsRef.current.has(item.id)) {
      setSessionTone('warn')
      setSessionStatus('This live item is already hosted in this browser.')
      return
    }

    try {
      rtcCleanupsRef.current.get(item.id)?.()
      setSessionTone('warn')
      setSessionStatus(`Opening live item ${item.name}...`)
      setSessionProgress(0)
      setItemProgress(item.id, 0)

      const db = getFirebaseDatabase()
      const offerSnapshot = await get(
        ref(db, `rooms/${activeRoom}/items/${item.id}/signal/offer`),
      )
      const offer = offerSnapshot.val() as RTCSessionDescriptionInit | null

      if (!offer) {
        throw new Error('No live WebRTC offer found for this item.')
      }

      markReceiverItem(item.id)
      const pc = new RTCPeerConnection(rtcConfig)
      const cleanupFns: Array<() => void> = []
      const receivedChunks: Uint8Array[] = []
      let expectedChunks = 0

      rtcCleanupsRef.current.set(item.id, () => {
        cleanupFns.forEach((cleanup) => cleanup())
        pc.close()
      })

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          void set(
            ref(
              db,
              `rooms/${activeRoom}/items/${
                item.id
              }/signal/receiverCandidates/${randomId(10)}`,
            ),
            event.candidate.toJSON(),
          )
        }
      }

      pc.ondatachannel = (event) => {
        const channel = event.channel

        channel.onmessage = (message) => {
          void handleWebRtcMessage(
            message.data,
            sessionKeyRef.current?.key,
            receivedChunks,
            (progress) => {
              setItemProgress(item.id, progress)
              setSessionProgress(progress)
            },
            (chunks) => {
              completeReceive(item, chunks)
              setItemProgress(item.id, 100)
              setSessionTone('good')
              setSessionStatus(`${item.name} received live.`)
              void touchSession(activeRoom, serverItems.length)
            },
            (messageText) => {
              setSessionTone('bad')
              setSessionStatus(messageText)
            },
            (count) => {
              expectedChunks = count
            },
            () => expectedChunks,
          )
        }
      }

      await pc.setRemoteDescription(offer)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      await set(ref(db, `rooms/${activeRoom}/items/${item.id}/signal/answer`), {
        type: answer.type,
        sdp: answer.sdp,
      })
      await update(ref(db, `rooms/${activeRoom}/items/${item.id}/meta`), {
        status: 'ready',
      })

      const unsubscribeCandidates = onChildAdded(
        ref(db, `rooms/${activeRoom}/items/${item.id}/signal/senderCandidates`),
        (snapshot) => {
          const candidate = snapshot.val() as RTCIceCandidateInit | null

          if (candidate) void pc.addIceCandidate(candidate)
        },
      )
      cleanupFns.push(unsubscribeCandidates)

      setSessionStatus('Connected. Waiting for encrypted live chunks...')
    } catch (error) {
      unmarkReceiverItem(item.id)
      void update(ref(getFirebaseDatabase(), `rooms/${activeRoom}/items/${item.id}/meta`), {
        status: 'failed',
      })
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  async function clearServerSession() {
    if (!activeRoom) return

    try {
      const roomId = activeRoom

      leaveLocalSession()
      if (roomId === PUBLIC_ROOM_ID) {
        const now = getCurrentTime()

        await remove(ref(getFirebaseDatabase(), `rooms/${roomId}/items`))
        await update(ref(getFirebaseDatabase(), `sessions/${roomId}`), {
          name: PUBLIC_ROOM_NAME,
          updatedAt: now,
          expiresAt: now + PORT_IDLE_MS,
          itemCount: 0,
        })
      } else {
        await remove(ref(getFirebaseDatabase(), `rooms/${roomId}`))
        await remove(ref(getFirebaseDatabase(), `sessions/${roomId}`))
      }
      setSessionName(createDefaultSessionName(sessions))
      sessionNameTouchedRef.current = false
      setPassword('')
      setSessionTone('good')
      setSessionStatus(
        roomId === PUBLIC_ROOM_ID ? 'Public contents cleared.' : 'Port removed.',
      )
    } catch (error) {
      setSessionTone('bad')
      setSessionStatus(getErrorMessage(error))
    }
  }

  function leaveLocalSession() {
    stopAllRtc(rtcCleanupsRef.current)
    roomUnsubscribeRef.current?.()
    roomUnsubscribeRef.current = null
    sessionKeyRef.current = null
    localItemIdsRef.current = new Set()
    receiverItemIdsRef.current = new Set()
    itemProgressRef.current = new Map()
    localLiveSourcesRef.current = new Map()
    setActiveRoom('')
    setActiveRoomName('')
    setSessionName(createDefaultSessionName(sessions))
    sessionNameTouchedRef.current = false
    setServerItems([])
    setLocalItemIds(new Set())
    setReceiverItemIds(new Set())
    setSessionProgress(0)
    resetResults()
  }

  function completeReceive(manifest: SessionItem, chunks: Uint8Array[]) {
    const blob = new Blob(chunks.map(toBlobPart), {
      type:
        manifest.kind === 'text'
          ? 'text/plain;charset=utf-8'
          : manifest.mime || 'application/octet-stream',
    })

    if (manifest.kind === 'text') {
      void blob.text().then((text) => {
        setResults((current) => ({
          ...current,
          [manifest.id]: {
            kind: 'text',
            name: manifest.name,
            mime: manifest.mime,
            size: manifest.size,
            text,
          },
        }))
      })
      return
    }

    const previousUrl = receiveUrlsRef.current.get(manifest.id)

    if (previousUrl) URL.revokeObjectURL(previousUrl)

    const url = URL.createObjectURL(blob)
    receiveUrlsRef.current.set(manifest.id, url)
    setResults((current) => ({
      ...current,
      [manifest.id]: {
        kind: 'file',
        name: manifest.name,
        mime: manifest.mime,
        size: manifest.size,
        url,
      },
    }))
  }

  function showLocalImageResult(
    itemId: string,
    manifest: PrivateManifest,
    payload: Uint8Array,
  ) {
    if (manifest.kind !== 'file' || !manifest.mime.startsWith('image/')) return

    const previousUrl = receiveUrlsRef.current.get(itemId)

    if (previousUrl) URL.revokeObjectURL(previousUrl)

    const blob = new Blob([toBlobPart(payload)], { type: manifest.mime })
    const url = URL.createObjectURL(blob)

    receiveUrlsRef.current.set(itemId, url)
    setResults((current) => ({
      ...current,
      [itemId]: {
        kind: 'file',
        name: manifest.name,
        mime: manifest.mime,
        size: manifest.size,
        url,
      },
    }))
  }

  function createManifest(
    itemTransport: TransferTransport,
    size: number,
    createdAt: number,
  ): PrivateManifest {
    return {
      version: 1,
      transport: itemTransport,
      kind,
      name: getPayloadName(),
      mime: getPayloadMime(),
      size,
      createdAt,
    }
  }

  function markLocalItem(id: string) {
    localItemIdsRef.current = new Set(localItemIdsRef.current).add(id)
    setLocalItemIds(new Set(localItemIdsRef.current))
  }

  function markReceiverItem(id: string) {
    receiverItemIdsRef.current = new Set(receiverItemIdsRef.current).add(id)
    setReceiverItemIds(new Set(receiverItemIdsRef.current))
  }

  function unmarkReceiverItem(id: string) {
    const next = new Set(receiverItemIdsRef.current)

    next.delete(id)
    receiverItemIdsRef.current = next
    setReceiverItemIds(next)
  }

  async function touchSession(roomId: string, itemCount: number) {
    const now = getCurrentTime()
    const expiresAt = now + PORT_IDLE_MS
    const db = getFirebaseDatabase()

    await update(ref(db, `rooms/${roomId}/meta`), {
      updatedAt: now,
      expiresAt,
    })
    const sessionPatch: {
      name?: string
      updatedAt: number
      expiresAt: number
      itemCount: number
    } = {
      updatedAt: now,
      expiresAt,
      itemCount,
    }

    if (roomId === PUBLIC_ROOM_ID) sessionPatch.name = PUBLIC_ROOM_NAME

    await update(ref(db, `sessions/${roomId}`), sessionPatch)
  }

  async function prunePublicContent() {
    const db = getFirebaseDatabase()
    const snapshot = await get(ref(db, `rooms/${PUBLIC_ROOM_ID}/items`))
    const items = snapshot.val() as Record<string, TransferItem> | null
    const now = getCurrentTime()

    await Promise.all(
      Object.entries(items ?? {})
        .filter(([, item]) => item.meta.createdAt + PORT_IDLE_MS <= now)
        .map(([id]) => remove(ref(db, `rooms/${PUBLIC_ROOM_ID}/items/${id}`))),
    )
  }

  function setItemProgress(id: string, progress: number) {
    itemProgressRef.current.set(id, progress)
    setServerItems((current) =>
      current.map((item) => (item.id === id ? { ...item, progress } : item)),
    )
  }

  function resetPayloadInput() {
    if (kind === 'text') setTextValue('')
    setFileValue(null)
    setIsFileDragging(false)
    if (filePreviewUrlRef.current) {
      URL.revokeObjectURL(filePreviewUrlRef.current)
      filePreviewUrlRef.current = ''
    }

    setFilePreviewUrl('')
    setFileInputVersion((current) => current + 1)
  }

  function handleFilePaste(event: ClipboardEvent) {
    const file = getFileFromClipboard(event)

    if (!file) return

    event.preventDefault()
    selectFile(file, 'pasted')
  }

  function handleFileDrag(event: DragEvent) {
    event.preventDefault()
    event.stopPropagation()
    setIsFileDragging(true)
  }

  function handleFileDragLeave(event: DragEvent) {
    event.preventDefault()
    event.stopPropagation()

    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsFileDragging(false)
    }
  }

  function handleFileDrop(event: DragEvent) {
    event.preventDefault()
    event.stopPropagation()
    setIsFileDragging(false)

    const file = event.dataTransfer.files?.[0]

    if (!file) return

    selectFile(file, 'dropped')
  }

  function resetResults() {
    setCopiedItemId('')
    setExpandedTextIds(new Set())
    setResults({})
    revokeAllUrls(receiveUrlsRef.current)
  }

  async function getPayloadBytes() {
    if (kind === 'text') return encodeText(textValue)
    if (!fileValue) throw new Error('No file selected.')

    return new Uint8Array(await fileValue.arrayBuffer())
  }

  function getPayloadName() {
    if (kind === 'text') return 'message.txt'
    return fileValue?.name || 'download'
  }

  function getPayloadMime() {
    if (kind === 'text') return 'text/plain;charset=utf-8'
    return fileValue?.type || 'application/octet-stream'
  }

  const canAddLocal = Boolean(activeRoom && selectedSize)
  const serverStoredCount = serverItems.filter(
    (item) => item.transport === 'stored',
  ).length
  const shouldShowActiveStatus = sessionStatus !== 'Public port opened.'

  return (
    <main className={activeRoom ? 'shell app-shell' : 'shell gate-shell'}>
      <section className={activeRoom ? 'appbar' : 'topbar'}>
        <div className="brand-lockup">
          <div className="brand-line">
            <h1>Transit Port</h1>
            <div className="security-pill">
              <ShieldCheck size={18} />
              <span>Private session</span>
            </div>
          </div>
          {activeRoom && <p>{activeRoomName}</p>}
        </div>
        {activeRoom ? (
          <div className="active-session">
            <span>Session open</span>
            <button type="button" onClick={leaveLocalSession}>
              <LogOut size={18} />
              Sign Out
            </button>
          </div>
        ) : null}
      </section>

      {!isFirebaseConfigured && (
        <section className="notice bad">
          <Lock size={18} />
          <span>
            Firebase config is missing. Check <code>src/firebase.ts</code> or
            add a <code>.env.local</code> override.
          </span>
        </section>
      )}

      {!activeRoom ? (
        <section className="gate-workspace">
          <section className="panel session-panel gate-panel">
            <div className="panel-heading">
              <div>
                <h2>Create Session</h2>
                <p>Start a new port with this name and password.</p>
              </div>
            </div>

            <div className="session-grid">
              <label className="field">
                <span>Session name</span>
                <div className="input-with-button">
                  <Link2 size={18} />
                  <input
                    value={sessionName}
                    onChange={(event) => {
                      sessionNameTouchedRef.current = true
                      setSessionName(event.target.value)
                    }}
                  />
                </div>
              </label>

              <label className="field">
                <span>Password</span>
                <div className="input-with-button">
                  <KeyRound size={18} />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="Required to decrypt"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((value) => !value)}
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </label>
            </div>

            <div className="actions">
              <button
                className="primary"
                type="button"
                onClick={() => void createSession()}
              >
                <Plus size={18} />
                Create Session
              </button>
            </div>

            <section className="join-block">
              <div className="panel-heading compact-heading">
                <div>
                  <h2>Join Session</h2>
                  <p>Public opens directly. Other ports ask for password.</p>
                </div>
              </div>

              <SessionDirectory
                sessions={sessions}
                activeRoom={activeRoom}
                currentTime={currentTime}
                onOpen={requestSessionOpen}
              />

              {pendingJoinSession && (
                <form className="join-prompt" onSubmit={submitPendingJoin}>
                  <div className="join-prompt-title">
                    <KeyRound size={18} />
                    <span>Password for {pendingJoinSession.name}</span>
                  </div>
                  <div className="join-prompt-row">
                    <div className="input-with-button">
                      <KeyRound size={18} />
                      <input
                        ref={joinPasswordInputRef}
                        type={showJoinPassword ? 'text' : 'password'}
                        value={joinPassword}
                        onChange={(event) => setJoinPassword(event.target.value)}
                        placeholder="Password"
                      />
                      <button
                        type="button"
                        onClick={() => setShowJoinPassword((value) => !value)}
                        title={
                          showJoinPassword ? 'Hide password' : 'Show password'
                        }
                      >
                        {showJoinPassword ? (
                          <EyeOff size={18} />
                        ) : (
                          <Eye size={18} />
                        )}
                      </button>
                    </div>
                    <button className="primary" type="submit">
                      <Lock size={18} />
                      Open
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingJoinSession(null)
                        setJoinPassword('')
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              <StatusPanel
                icon={<Lock />}
                tone={sessionTone}
                status={sessionStatus}
                progress={sessionProgress}
              />
            </section>
          </section>
        </section>
      ) : (
        <>
          <section className="transfer-workspace">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Upload</h2>
                  <p>Prepare something here, then add it to this session.</p>
                </div>
                <span className="metric">{formatBytes(selectedSize)}</span>
              </div>

          <div className="field-row">
            <label>
              <span>Where it goes</span>
              <div className="segmented">
                <button
                  className={transport === 'stored' ? 'selected' : ''}
                  type="button"
                  onClick={() => setTransport('stored')}
                >
                  <Database size={17} />
                  Server temp
                </button>
                <button
                  className={transport === 'webrtc' ? 'selected' : ''}
                  type="button"
                  onClick={() => setTransport('webrtc')}
                >
                  <RadioTower size={17} />
                  Live here
                </button>
              </div>
            </label>
          </div>

          <div className="field-row">
            <label>
              <span>Type</span>
              <div className="segmented">
                <button
                  className={kind === 'text' ? 'selected' : ''}
                  type="button"
                  onClick={() => setKind('text')}
                >
                  <Clipboard size={17} />
                  Text
                </button>
                <button
                  className={kind === 'file' ? 'selected' : ''}
                  type="button"
                  onClick={() => setKind('file')}
                >
                  <FileArchive size={17} />
                  File
                </button>
              </div>
            </label>
          </div>

          {kind === 'text' ? (
            <label className="field">
              <span>Text data</span>
              <textarea
                value={textValue}
                onChange={(event) => setTextValue(event.target.value)}
                placeholder="Paste or type text"
                rows={7}
              />
            </label>
          ) : (
            <label
              className={isFileDragging ? 'dropzone dragging' : 'dropzone'}
              onDragEnter={handleFileDrag}
              onDragOver={handleFileDrag}
              onDragLeave={handleFileDragLeave}
              onDrop={handleFileDrop}
              onPaste={handleFilePaste}
              tabIndex={0}
            >
              {filePreviewUrl ? (
                <img
                  className="upload-image-preview"
                  src={filePreviewUrl}
                  alt={fileValue?.name || 'Selected image'}
                />
              ) : (
                <Upload size={28} />
              )}
              <strong>{fileValue ? fileValue.name : 'Choose a file'}</strong>
              <span>
                {fileValue
                  ? `${formatBytes(fileValue.size)} · ${
                      fileValue.type || 'unknown type'
                    }`
                  : 'Click, paste an image, or drop a file here.'}
              </span>
              <input
                key={fileInputVersion}
                type="file"
                onChange={(event) =>
                  event.target.files?.[0] &&
                  selectFile(event.target.files[0], 'chosen')
                }
              />
            </label>
          )}

          <div className="actions">
            <button
              className="primary"
              type="button"
              disabled={!canAddLocal}
              onClick={() => void addLocalItem()}
            >
              <Plus size={18} />
              Add to Session
            </button>
          </div>
          {shouldShowActiveStatus && (
            <StatusPanel
              icon={<Lock />}
              tone={sessionTone}
              status={sessionStatus}
              progress={sessionProgress}
            />
          )}
            </section>

            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>Current Contents</h2>
                  <p>Everything already published in this session.</p>
                </div>
                <span className="metric">{serverStoredCount} stored</span>
              </div>

          <ItemList
            emptyText={
              activeRoom
                ? 'Nothing is in server yet.'
                : 'Enter a session to see server items.'
            }
            items={serverItems}
            localItemIds={localItemIds}
            receiverItemIds={receiverItemIds}
            renderAction={(item) => {
              if (item.transport === 'stored') {
                return (
                  <button
                    type="button"
                    onClick={() => void openStoredItem(item)}
                    disabled={item.status === 'uploading'}
                  >
                    <Download size={18} />
                    Open
                  </button>
                )
              }

              if (localItemIds.has(item.id)) {
                if (
                  item.transport === 'webrtc' &&
                  (item.status === 'complete' || item.status === 'failed')
                ) {
                  return (
                    <button
                      type="button"
                      onClick={() => void reliveLiveItem(item)}
                    >
                      <RadioTower size={18} />
                      Relive
                    </button>
                  )
                }

                return (
                  <span className="label local">
                    <Wifi size={15} />
                    Here
                  </span>
                )
              }

              if (receiverItemIds.has(item.id)) {
                return (
                  <span className="label local">
                    <Wifi size={15} />
                    Here
                  </span>
                )
              }

              return (
                <button
                  type="button"
                  onClick={() => void openLiveItem(item)}
                  disabled={item.status === 'complete'}
                >
                  <RadioTower size={18} />
                  Open Live
                </button>
              )
            }}
            renderResult={(item) => {
              const result = results[item.id]
              if (!result) return null

              return (
                <ReceiveResultView
                  itemId={item.id}
                  result={result}
                  expanded={expandedTextIds.has(item.id)}
                  copied={copiedItemId === item.id}
                  onCopy={() => {
                    void navigator.clipboard
                      .writeText(result.text ?? '')
                      .then(() => {
                        setCopiedItemId(item.id)
                        window.setTimeout(() => setCopiedItemId(''), 1400)
                      })
                  }}
                  onToggleExpanded={() => {
                    setExpandedTextIds((current) => {
                      const next = new Set(current)

                      if (next.has(item.id)) next.delete(item.id)
                      else next.add(item.id)

                      return next
                    })
                  }}
                />
              )
            }}
          />
              <div className="actions danger-zone">
                <button type="button" onClick={() => void clearServerSession()}>
                  <Trash2 size={18} />
                  Clear Server
                </button>
              </div>
            </section>
          </section>
        </>
      )}

      <footer className="site-credit">
        <a
          href="https://github.com/jingjie00/transit-port"
          rel="noreferrer"
          target="_blank"
        >
          https://github.com/jingjie00/transit-port
        </a>
        <span>Built by Tan Jing Jie (Jay)</span>
        <a href="https://jingjietan.com" rel="noreferrer" target="_blank">
          jingjietan.com
        </a>
      </footer>
    </main>
  )
}

function SessionDirectory({
  sessions,
  activeRoom,
  currentTime,
  onOpen,
}: {
  sessions: PublicSession[]
  activeRoom: string
  currentTime: number
  onOpen: (session: PublicSession) => void
}) {
  const visibleSessions = sessions.filter(
    (session) =>
      session.isPublic || getSessionRemainingMs(session, currentTime) > 0,
  )

  return (
    <section className="session-directory">
      {visibleSessions.length === 0 ? (
        <p className="empty-state">No sessions yet.</p>
      ) : (
        <div className="session-pills">
          {visibleSessions.map((session) => {
            const remainingMs = getSessionRemainingMs(session, currentTime)
            const countdown = session.isPublic
              ? 'always open'
              : `${formatCountdown(remainingMs)} left`

            return (
              <button
                className={
                  activeRoom === session.id
                    ? 'session-pill active'
                    : 'session-pill'
                }
                key={session.id}
                type="button"
                disabled={activeRoom === session.id}
                onClick={() => onOpen(session)}
                title={`${session.itemCount} item${
                  session.itemCount === 1 ? '' : 's'
                }, ${countdown}, ${formatRelativeTime(session.updatedAt)}`}
              >
                <span>{session.name}</span>
                <small>{countdown}</small>
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

function ItemList({
  emptyText,
  items,
  localItemIds,
  receiverItemIds,
  renderAction,
  renderResult,
}: {
  emptyText: string
  items: SessionItem[]
  localItemIds: Set<string>
  receiverItemIds: Set<string>
  renderAction: (item: SessionItem) => ReactNode
  renderResult?: (item: SessionItem) => ReactNode
}) {
  return (
    <section className="item-list">
      <div className="item-list-title">
        <List size={18} />
        <h3>Items</h3>
        <span>{items.length}</span>
      </div>

      {items.length === 0 ? (
        <p className="empty-state">{emptyText}</p>
      ) : (
        <div className="items">
          {items.map((item) => {
            const isLocal = localItemIds.has(item.id)
            const isReceiver = receiverItemIds.has(item.id)
            const place =
              item.transport === 'stored'
                ? isLocal
                  ? 'server · added here'
                  : 'server'
                : isLocal
                  ? 'local live here'
                  : isReceiver
                    ? 'received here'
                    : 'remote live'

            return (
              <article className="item-row" key={item.id}>
                <div className="item-main">
                  <div className="item-icon">
                    {item.kind === 'text' ? (
                      <Clipboard size={18} />
                    ) : item.mime.startsWith('image/') ? (
                      <ImageIcon size={18} />
                    ) : (
                      <FileArchive size={18} />
                    )}
                  </div>
                  <div>
                    <strong>{item.name}</strong>
                    <p>
                      {place} · {formatBytes(item.size)} · {item.status}
                    </p>
                  </div>
                </div>
                <div className="item-actions">{renderAction(item)}</div>
                <div className="mini-progress">
                  <span style={{ width: `${Math.max(0, item.progress)}%` }} />
                </div>
                {renderResult?.(item)}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}

function ReceiveResultView({
  itemId,
  result,
  expanded,
  copied,
  onCopy,
  onToggleExpanded,
}: {
  itemId: string
  result: ReceiveResult
  expanded: boolean
  copied: boolean
  onCopy: () => void
  onToggleExpanded: () => void
}) {
  const textPreview =
    result.text && !expanded ? result.text.slice(0, TEXT_PREVIEW_LIMIT) : result.text
  const isTextTruncated =
    Boolean(result.text) &&
    (result.text?.length ?? 0) > TEXT_PREVIEW_LIMIT &&
    !expanded

  return (
    <section className="result in-item" aria-label={`Result for ${itemId}`}>
      {result.kind === 'text' ? (
        <>
          <pre className="text-output">
            {textPreview}
            {isTextTruncated ? '\n\n...' : ''}
          </pre>
          <div className="actions compact">
            <button type="button" onClick={onCopy}>
              {copied ? <Check size={18} /> : <Copy size={18} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            {(result.text?.length ?? 0) > TEXT_PREVIEW_LIMIT && (
              <button type="button" onClick={onToggleExpanded}>
                {expanded ? <EyeOff size={18} /> : <Eye size={18} />}
                {expanded ? 'Collapse' : 'Expand'}
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          {result.mime.startsWith('image/') && result.url && (
            <img className="image-preview" src={result.url} alt={result.name} />
          )}
          <a className="download-link" href={result.url} download={result.name}>
            <Download size={18} />
            Download
          </a>
        </>
      )}
    </section>
  )
}

async function sendEncryptedOverChannel(
  channel: RTCDataChannel,
  payload: Uint8Array,
  key: CryptoKey,
  onProgress: (progress: number) => void,
) {
  const totalChunks = Math.max(1, Math.ceil(payload.byteLength / WEBRTC_CHUNK_SIZE))

  await sendChannelJson(channel, { type: 'start', totalChunks })

  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * WEBRTC_CHUNK_SIZE
    const chunk = payload.subarray(start, start + WEBRTC_CHUNK_SIZE)
    const encrypted = await encryptBytes(chunk, key)

    await sendChannelJson(channel, {
      type: 'chunk',
      index,
      payload: encrypted,
    })
    onProgress(Math.round(((index + 1) / totalChunks) * 100))
  }

  await sendChannelJson(channel, { type: 'done' })
}

async function sendChannelJson(channel: RTCDataChannel, value: unknown) {
  if (channel.readyState !== 'open') {
    throw new Error('WebRTC channel closed before transfer completed.')
  }

  while (channel.bufferedAmount > 1_500_000) {
    await new Promise<void>((resolve) => {
      channel.onbufferedamountlow = () => resolve()
    })
  }

  channel.send(JSON.stringify(value))
}

async function handleWebRtcMessage(
  data: unknown,
  key: CryptoKey | undefined,
  chunks: Uint8Array[],
  onProgress: (progress: number) => void,
  onDone: (chunks: Uint8Array[]) => void,
  onError: (message: string) => void,
  setExpectedChunks: (count: number) => void,
  getExpectedChunks: () => number,
) {
  if (typeof data !== 'string') return
  if (!key) {
    onError('Password key is no longer available.')
    return
  }

  try {
    const message = JSON.parse(data) as
      | { type: 'start'; totalChunks: number }
      | { type: 'chunk'; index: number; payload: CipherPayload }
      | { type: 'done' }

    if (message.type === 'start') {
      setExpectedChunks(message.totalChunks)
      onProgress(0)
      return
    }

    if (message.type === 'chunk') {
      chunks[message.index] = await decryptBytes(message.payload, key)
      const received = chunks.filter(Boolean).length
      const total = getExpectedChunks()

      onProgress(total ? Math.round((received / total) * 100) : 0)
      return
    }

    if (message.type === 'done') {
      onDone(chunks.filter(Boolean))
    }
  } catch {
    onError('Could not decrypt WebRTC data. Check the password and sender tab.')
  }
}

function StatusPanel({
  icon,
  tone,
  status,
  progress,
}: {
  icon: ReactNode
  tone: StatusTone
  status: string
  progress: number
}) {
  return (
    <div className={`status ${tone}`}>
      <div className="status-line">
        {icon}
        <span>{status}</span>
      </div>
      <div className="progress">
        <span style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
      </div>
    </div>
  )
}

function stopAllRtc(cleanups: Map<string, () => void>) {
  cleanups.forEach((cleanup) => cleanup())
  cleanups.clear()
}

function revokeAllUrls(urls: Map<string, string>) {
  urls.forEach((url) => URL.revokeObjectURL(url))
  urls.clear()
}

function formatBytes(bytes: number) {
  if (!bytes) return '0 B'

  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  )
  const value = bytes / 1024 ** exponent

  return `${value.toFixed(value >= 10 || exponent === 0 ? 0 : 1)} ${
    units[exponent]
  }`
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

function getCurrentTime() {
  return Date.now()
}

function slugifySessionName(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function createDefaultSessionName(existingSessions: PublicSession[] = []) {
  const usedNames = new Set(
    existingSessions.map((session) => slugifySessionName(session.name)),
  )

  for (let index = 0; index < 20; index += 1) {
    const candidate = `Port ${randomFourDigits()}`

    if (!usedNames.has(slugifySessionName(candidate))) return candidate
  }

  return `Port ${Date.now().toString().slice(-4)}`
}

function randomFourDigits() {
  const bytes = crypto.getRandomValues(new Uint16Array(1))

  return String(bytes[0] % 10_000).padStart(4, '0')
}

function getFileFromClipboard(event: ClipboardEvent | globalThis.ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files ?? [])
  const directImage = files.find((file) => file.type.startsWith('image/'))

  if (directImage) return renamePastedImage(directImage)

  const items = Array.from(event.clipboardData?.items ?? [])

  for (const item of items) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue

    const file = item.getAsFile()
    if (file) return renamePastedImage(file)
  }

  return null
}

function renamePastedImage(file: File) {
  const extension = getImageExtension(file.type)
  const fallbackName = `pasted-image-${Date.now()}.${extension}`

  if (file.name && !file.name.startsWith('image.')) return file

  return new File([file], fallbackName, {
    lastModified: file.lastModified || Date.now(),
    type: file.type || 'image/png',
  })
}

function getImageExtension(type: string) {
  if (type === 'image/jpeg') return 'jpg'
  if (type === 'image/webp') return 'webp'
  if (type === 'image/gif') return 'gif'
  if (type === 'image/avif') return 'avif'

  return 'png'
}

function getSessionRemainingMs(session: PublicSession, now: number) {
  if (session.isPublic) return Number.POSITIVE_INFINITY

  const expiresAt = Math.min(
    session.expiresAt || 0,
    (session.updatedAt || 0) + PORT_IDLE_MS,
  )

  return Math.max(0, expiresAt - now)
}

function formatCountdown(value: number) {
  if (!Number.isFinite(value)) return 'always open'

  const totalSeconds = Math.max(0, Math.ceil(value / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  if (hours > 0) return `${hours}h ${minutes}m`

  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function formatRelativeTime(value: number) {
  if (!value) return 'no activity'

  const seconds = Math.max(0, Math.floor((getCurrentTime() - value) / 1000))

  if (seconds < 60) return 'just now'

  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`

  return `${Math.floor(hours / 24)}d ago`
}

function toBlobPart(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength)

  copy.set(bytes)
  return copy.buffer
}

export default App
