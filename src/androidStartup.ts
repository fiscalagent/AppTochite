import { App } from '@capacitor/app'
// Load the shared base styles in the document, not through the dynamic
// module preloader: offline font imports must not reject the app import.
import './styles/tokens.css'
import './styles/reset.css'
import { beginLaunch, shouldOfferRecovery } from './utils/launchGuard'

// Keep App, seed, Dexie migrations and backup providers out of the startup graph.
const shortcut = 'apptochite://recovery'
let normal = false
let requested = location.search === '?recovery=1'

function openApp() {
  normal = true
  beginLaunch()
  void import('./main')
}

async function start() {
  if (requested) history.replaceState(null, '', '/')
  // Android normally recreates the task for a static shortcut. Also handle
  // launchers delivering a second intent to an existing singleTask activity.
  void App.addListener('appUrlOpen', ({ url }) => {
    if (url !== shortcut) return
    requested = true
    if (normal) location.replace('/?recovery=1')
  }).catch(() => undefined)
  const launch = await App.getLaunchUrl().catch(() => undefined)
  const interrupted = shouldOfferRecovery()
  if (requested || launch?.url === shortcut || interrupted) {
    const [{ Recovery }, { createRoot }, { createElement }] = await Promise.all([
      import('./screens/Recovery/entry'), import('react-dom/client'), import('react'),
    ])
    const root = createRoot(document.getElementById('root')!)
    root.render(createElement(Recovery, { interrupted, onNormal: () => {
      root.unmount()
      openApp()
    } }))
  } else {
    openApp()
  }
}

void start()
