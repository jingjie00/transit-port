import { initializeApp, type FirebaseOptions } from 'firebase/app'
import { getDatabase } from 'firebase/database'

const fallbackFirebaseConfig: FirebaseOptions = {
  apiKey: 'AIzaSyBrGRjJ7dG_ZsmTUdRRSStnbUlUd7X2izg',
  authDomain: 'transit-port.firebaseapp.com',
  databaseURL:
    'https://transit-port-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'transit-port',
  appId: '1:402749128994:web:adbec9972f2653f680a57b',
  messagingSenderId: '402749128994',
}

const firebaseConfig: FirebaseOptions = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || fallbackFirebaseConfig.apiKey,
  authDomain:
    import.meta.env.VITE_FIREBASE_AUTH_DOMAIN ||
    fallbackFirebaseConfig.authDomain,
  databaseURL:
    import.meta.env.VITE_FIREBASE_DATABASE_URL ||
    fallbackFirebaseConfig.databaseURL,
  projectId:
    import.meta.env.VITE_FIREBASE_PROJECT_ID || fallbackFirebaseConfig.projectId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID || fallbackFirebaseConfig.appId,
  messagingSenderId:
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID ||
    fallbackFirebaseConfig.messagingSenderId,
}

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
    firebaseConfig.authDomain &&
    firebaseConfig.databaseURL &&
    firebaseConfig.projectId &&
    firebaseConfig.appId,
)

const app = isFirebaseConfigured ? initializeApp(firebaseConfig) : undefined

export function getFirebaseDatabase() {
  if (!app) {
    throw new Error('Firebase environment variables are not configured.')
  }

  return getDatabase(app)
}
