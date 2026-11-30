import { useState, useEffect, useRef, useMemo, useCallback, Suspense, lazy, memo, type ReactNode } from 'react'
import { ArrowLeft, Loader2, WifiOff } from 'lucide-react'
import type { TabView } from './types'
import { getResolvedTheme, toggleTheme, applyTheme, initThemeListener } from './lib/theme'
import { supabase, changeParticipantPassword } from './lib/supabase'
import { screenDirection, type ScreenDirection } from './lib/navTransition'
import { withViewTransition } from './lib/viewTransition'
import { useToast } from './context/ToastContext'
import JoinScreen from './components/JoinScreen'
import ErrorBoundary from './components/ErrorBoundary'
const importNotesScreen = () => import('./components/NotesScreen')
const NotesScreen = lazy(importNotesScreen)
import { spanishSuccess } from './lib/espanaFlair'
import { friendlyError } from './lib/friendlyError'
import { useListData } from './hooks/useListData'
import { clearFailedOps } from './hooks/useOfflineQueue'
import { syncRotatedSubscription } from './lib/push'
import { LS } from './lib/storage'

// Code splitting: lazy-load screens that aren't needed on first paint.
// Die Import-Funktionen liegen separat, damit sie sich nach dem Login im
// Idle vorladen lassen (sonst zeigt der erste Besuch eines Tabs kurz den
// 🏖️-Loader — genau das wirkt wie „die Seite baut neu“).
const importBringScreen = () => import('./components/BringScreen')
const importExpenseScreen = () => import('./components/ExpenseScreen')
const importSettingsScreen = () => import('./components/SettingsScreen')
const importBristolScreen = () => import('./components/BristolScreen')
const importWeatherScreen = () => import('./components/WeatherScreen')
const importTripPlanScreen = () => import('./components/TripPlanScreen')
const importOpeningHoursScreen = () => import('./components/OpeningHoursScreen')
const importDayMapScreen = () => import('./components/DayMapScreen')
const importRecipesScreen = () => import('./components/RecipesScreen')
const importQuizScreen = () => import('./components/QuizScreen')

const BringScreen = lazy(importBringScreen)
const ExpenseScreen = lazy(importExpenseScreen)
const SettingsScreen = lazy(importSettingsScreen)
const BristolScreen = lazy(importBristolScreen)
const WeatherScreen = lazy(importWeatherScreen)
const TripPlanScreen = lazy(importTripPlanScreen)
const OpeningHoursScreen = lazy(importOpeningHoursScreen)
const DayMapScreen = lazy(importDayMapScreen)
const QuizScreen = lazy(importQuizScreen)

// Besuchte Panes bleiben gemountet (idle = display:none). Ohne memo rendert
// jedes App-Update (Realtime-Refetch, Toast, Theme- oder Tab-Wechsel) ALLE
// besuchten Screens neu — inkl. Leaflet (Wetter) und Recharts (Ausgaben).
// memo um die lazy-Komponente ist unproblematisch: Chunk-Auflösung und die
// Suspense-Fallbacks laufen unverändert weiter.
const MemoNotes = memo(NotesScreen)
const MemoBring = memo(BringScreen)
const MemoExpense = memo(ExpenseScreen)
const MemoSettings = memo(SettingsScreen)
const MemoBristol = memo(BristolScreen)
const MemoWeather = memo(WeatherScreen)
const MemoDay = memo(DayScreen)

// Leichte Screens direkt nach dem Login, schwere (Bristol ~416 kB, Wetter
// ~167 kB) erst im Idle — sie liegen sonst unnötig im Mobilfunk-Datenvolumen.
const SCREEN_CHUNKS_EAGER = [
  importBringScreen,
  importTripPlanScreen,
  importSettingsScreen,
  importExpenseScreen,
  importNotesScreen,
]
// Bristol (~416 kB) und die Tageskarte (Leaflet, ~150 kB) bleiben bewusst draußen:
// der Idle-Prefetch zog sie sonst in jeder Sitzung mit, obwohl Bristol eine
// Spaß-Seite ist und die Karte erst auf Tippen gebraucht wird. Beide laden beim
// ersten Öffnen (dann aus dem Cache).
const SCREEN_CHUNKS_IDLE = [
  // Die Küche öffnet auf der Einkaufsliste — deren Chunk ist der häufigste.
  () => import('./components/ListScreen'),
  importWeatherScreen,
  importOpeningHoursScreen,
  importRecipesScreen,
  importQuizScreen,
]
import DayScreen from './components/DayScreen'
import EmergencySheet from './components/EmergencySheet'
import { useTripPlan } from './hooks/useTripPlan'
import { useWakeTimer } from './hooks/useWakeTimer'
import { useTripWeather } from './hooks/useTripWeather'
import KuecheScreen, { type KuecheSegment } from './components/KuecheScreen'
import BottomNav from './components/BottomNav'
import MoreSheet from './components/MoreSheet'
import { useBackNav } from './hooks/useBackNav'
import { usePersistedState } from './hooks/usePersistedState'
import { tripDays, tripDay } from './lib/trip'
import { isoDay } from './lib/tripPlan'
import BristolGate from './components/BristolGate'

function TabLoader() {
  return (
    <div className="tab-loader" role="status" aria-label="Wird geladen">
      <Loader2 size={18} strokeWidth={2} className="spin" aria-hidden="true" />
      <span className="tab-loader-text">Lädt…</span>
    </div>
  )
}

/**
 * Ein Screen als „Pane“: bleibt nach dem ersten Besuch gemountet und wird nur
 * versteckt. Das ist der Kern gegen das Flackern: kein Remount, kein erneuter
 * Chunk-Load, keine verlorenen Formular-/Filter-Zustände.
 *
 * Bewusst OHNE Animation: jeder Ein-/Überblender über der ganzen Seite wurde
 * auf dem Gerät als Flackern wahrgenommen. Der Wechsel ist ein harter Schnitt;
 * Bewegung gibt es nur an Kleinteilen (Nav-Pille, Kopfzeile).
 */
function ScreenPane({
  id,
  active,
  direction,
  children,
}: {
  id: TabView
  active: boolean
  direction: ScreenDirection
  children: ReactNode
}) {
  // Einlauf-Animation nur beim ersten Einblenden (`data-fresh`). Bei jedem
  // späteren Wechsel animiert der View Transition; eine Pane-Animation, die
  // dabei neu startet, wird in den neuen Schnappschuss eingebacken und lässt
  // den Screen für die Dauer des Übergangs blass aufleuchten.
  const [fresh, setFresh] = useState(true)
  useEffect(() => {
    if (!fresh) return
    // Nach dem Ende der Kinder-Animation (0.44 s + 0.09 s Versatz) fällt der
    // Marker weg — danach darf `display:none`/`block` nichts mehr auslösen.
    const timer = window.setTimeout(() => setFresh(false), 700)
    return () => window.clearTimeout(timer)
  }, [fresh])

  return (
    <div
      className="screen-pane"
      data-tab={id}
      data-state={active ? 'active' : 'idle'}
      data-dir={direction}
      data-fresh={fresh ? '' : undefined}
      aria-hidden={active ? undefined : true}
    >
      {children}
    </div>
  )
}

import './App.css'
import './nav.css'
import './design.css'
import './design-expense.css'
import './design-bristol.css'
// View Transitions: Shared-Element-Kupplung Hub-Kachel → Screen-Kopf samt
// Root-Keyframes (hier zusätzlich, damit design.css unangetastet bleibt).
import './components/view-transitions.css'

// ── Confetti helper: spanische Flagge (Rot-Gelb-Rot) ─────────────────
async function fireConfetti() {
  const { default: confetti } = await import('canvas-confetti')
  const colors = ['#AA151B', '#F1BF00', '#AA151B']
  // Burst 1: center, upward
  confetti({
    particleCount: 80,
    spread: 70,
    origin: { y: 0.6 },
    colors,
    startVelocity: 35,
    scalar: 0.9,
  })
  // Burst 2: left side
  setTimeout(() => {
    confetti({
      particleCount: 50,
      angle: 60,
      spread: 55,
      origin: { x: 0, y: 0.7 },
      colors,
      startVelocity: 40,
    })
  }, 200)
  // Burst 3: right side
  setTimeout(() => {
    confetti({
      particleCount: 50,
      angle: 120,
      spread: 55,
      origin: { x: 1, y: 0.7 },
      colors,
      startVelocity: 40,
    })
  }, 400)
  // Vibrate
  navigator.vibrate?.([100, 50, 100, 50, 200])
}

/**
 * Startbild, solange eine gespeicherte Sitzung geprüft wird. Ohne das blitzt bei
 * jedem Öffnen der Login auf, obwohl man angemeldet ist: userName/list sind in
 * den ersten Momenten null. Gleiches Markup wie in index.html, damit der Wechsel
 * von der statischen Seite in die App unsichtbar ist.
 */
function BootSplash() {
  return (
    <div className="boot-splash" role="status" aria-label="Fiesta Siesta wird geladen">
      <span className="boot-flag" aria-hidden="true">
        <span></span><span></span><span></span>
      </span>
      <span className="boot-name">Fiesta Siesta</span>
    </div>
  )
}

export default function App() {
  const { toast } = useToast()

  const {
    userName, list, participantId, shoppingItems, bringItems, categories,
    notes, expenses, expenseSplits, expenseQuotas, participants, adminUnlocked,
    isAdmin, shoppingCategories, bringCategories, knownPersons, userBalance,
    expenseTotal, checkedCount, isLoading, isOnline, queueLength, failedCount, flushQueue, restoringSession,
    setList, setAdminUnlocked,
    fetchItems, fetchCategories, fetchNotes, fetchExpenses, fetchParticipants, fetchExpenseQuotas, fetchSettlements,
    refreshAll,
    toggleShoppingItem, deleteShoppingItem, undoDelete, batchToggleShoppingItems, toggleBringItem, deleteBringItem, reorderItems, reorderNotes, toggleNoteFavorite,
    addPendingItem,
    addPendingExpense, removePendingExpense,
    handleJoin, handleLeave, handleRename,
    undoState,
    settlements,
  } = useListData()

  // ── Tab state ──────────────────────────────────────────────────────
  const [tab, setTabState] = useState<TabView>('home')
  const [moreOpen, setMoreOpen] = useState(false)
  const [emergencyOpen, setEmergencyOpen] = useState(false)
  // Küche-Segment: Einkaufsliste links und immer der Einstieg (v0.78).
  const [kuecheSegment, setKuecheSegment] = useState<KuecheSegment>('shopping')
  // Beim Betreten der Küche steht immer die Einkaufsliste vorn (Flo: „per Default
  // immer angezeigt"). Der Wechsel INNERHALB der Küche lässt das Segment stehen.
  const wasKuecheRef = useRef(false)
  useEffect(() => {
    const isKueche = tab === 'recipes'
    if (isKueche && !wasKuecheRef.current) setKuecheSegment('shopping')
    wasKuecheRef.current = isKueche
  }, [tab])

  // Reiseplan + Wetter-Vorschau: EIN Aufruf für Heute und Reise. Zwei Hook-
  // Instanzen würden denselben Realtime-Kanal doppelt abonnieren (wirft beim
  // zweiten subscribe) und die Vorschläge zweimal laden. `tab` mitgeben, damit
  // der Plan beim Betreten der Screens nachgeladen wird.
  const { plan: tripPlan, proposalCount: tripProposalCount } = useTripPlan(list?.id, tab)

  // `pushsubscriptionchange` legt ein rotiertes Abo im Cache ab; nachziehen darf
  // nicht erst beim Öffnen der Einstellungen passieren — sonst schickt der Server
  // so lange auf einen toten Endpoint, bis jemand Settings besucht.
  useEffect(() => {
    if (!list?.id || !userName) return
    void syncRotatedSubscription(list.id, userName)
  }, [list?.id, userName])
  // Wecker klingelt lokal, solange die App offen ist; sonst übernimmt der Cron-Push.
  useWakeTimer(tripPlan)
  const tripWeather = useTripWeather()

  const tabRef = useRef<TabView>('home')
  // Richtung des Wechsels: vorwärts = tiefer in den Baum, zurück = zurück.
  // Bewusst im Callback statt im Render (StrictMode rendert zweimal).
  const [screenDir, setScreenDir] = useState<ScreenDirection>('side')
  // Besuchte Screens bleiben gemountet (Pane-Ansatz) — nur der erste Besuch
  // mountet wirklich, danach wird nur noch ein- und ausgeblendet.
  const [visited, setVisited] = useState<ReadonlySet<TabView>>(() => new Set<TabView>(['home']))
  // Spiegel für die Callbacks: navigate muss VOR dem Übergang wissen, ob der
  // Ziel-Screen schon gemountet ist (den State im Callback zu lesen wäre
  // veraltet); ein Ref ist dort der ehrliche Weg.
  const visitedRef = useRef<ReadonlySet<TabView>>(new Set<TabView>(['home']))

  const setTab = useCallback((next: TabView) => {
    const prev = tabRef.current
    if (prev === next) return
    tabRef.current = next
    setScreenDir(screenDirection(prev, next))
    if (!visitedRef.current.has(next)) {
      visitedRef.current = new Set(visitedRef.current).add(next)
      setVisited(visitedRef.current)
    }
    setTabState(next)
  }, [])

  /**
   * Navigation mit Übergang: JEDER Screen-Wechsel läuft über withViewTransition.
   * `sharedName` morpht eine Hub-Kachel in den Ziel-Kopf (data-vt am <html>),
   * `extra` bündelt Zusatz-Updates (z. B. das Küchen-Segment) in denselben
   * Commit. Ohne API-Support, bei unbesuchtem Ziel-Screen (Suspense-Chunk evtl.
   * nicht geladen — der Übergang dürfte auf dem Loader hängen) oder unter
   * reduced-motion wechselt navigate direkt: altes Verhalten.
   */
  const navigate = useCallback(
    (next: TabView, opts?: { sharedName?: string; extra?: () => void }) => {
      const prev = tabRef.current
      if (prev === next) {
        // Derselbe Screen: kein Übergang, aber Extras trotzdem setzen.
        opts?.extra?.()
        return
      }
      const applyState = () => {
        opts?.extra?.()
        setTab(next)
      }
      if (!visitedRef.current.has(next)) {
        // Erster Besuch: der Ziel-Baum wartet evtl. noch auf Suspense —
        // ein View Transition würde dort für immer auf dem Loader stehen.
        applyState()
        return
      }
      withViewTransition(applyState, {
        sharedName: opts?.sharedName,
        direction: screenDirection(prev, next),
      })
    },
    [setTab],
  )

  // Lazy-Chunks im Idle vorladen: der erste Besuch eines Tabs zeigt sonst den
  // Loader und wirkt wie ein Neuaufbau. Wetter (Leaflet, ~167 kB) und Bristol
  // (Recharts, ~418 kB) nur, wenn die Verbindung es hergibt — im Mobilfunk
  // (2G/3G oder Data-Saver) bleiben sie im Lazy-Chunk, bis der Tab geöffnet wird.
  useEffect(() => {
    if (!list?.id) return
    const conn = (navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string }
    }).connection
    const cheapLink = !conn || (!conn.saveData && !/2g|slow-2g|3g/.test(conn.effectiveType ?? ''))
    // Auch die leichten Screens nicht ins Mobilfunk-Datenvolumen drücken:
    // sechs parallele Chunk-Downloads direkt nach dem Login sind ein Burst.
    if (cheapLink) {
      for (const load of SCREEN_CHUNKS_EAGER) void load().catch(() => {})
    }
    if (!cheapLink) return
    const runIdle = () => {
      for (const load of SCREEN_CHUNKS_IDLE) void load().catch(() => {})
    }
    const run = runIdle
    type IdleWindow = Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    const w = window as IdleWindow
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(run, { timeout: 2500 })
      return () => w.cancelIdleCallback?.(id)
    }
    const id = window.setTimeout(run, 1200)
    return () => window.clearTimeout(id)
  }, [list?.id])

  // Jeder Tab beginnt oben — sonst landet man beim Wechsel mitten im Inhalt.
  // `html { scroll-behavior: smooth }` würde den Sprung animieren (sieht aus
  // wie ein Ruckeln), deshalb kurz auf hart schalten.
  useEffect(() => {
    const html = document.documentElement
    const previous = html.style.scrollBehavior
    html.style.scrollBehavior = 'auto'
    window.scrollTo(0, 0)
    html.style.scrollBehavior = previous
  }, [tab])

  // ── PWA update available banner ─────────────────────────────────────
  const [updateAvailable, setUpdateAvailable] = useState(false)

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const sw = navigator.serviceWorker
    // A controller already present means this is a returning session — only
    // then does a new service worker count as a real "update" worth announcing.
    const hadController = !!sw.controller

    const onControllerChange = () => {
      if (hadController) setUpdateAvailable(true)
    }
    sw.addEventListener('controllerchange', onControllerChange)

    sw.ready.then((registration) => {
      // A waiting worker only matters for sessions that were already controlled
      // (a fresh install claims the page and must not show the banner).
      if (registration.waiting && hadController) {
        setUpdateAvailable(true)
      }
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing
        if (!installing) return
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && sw.controller) {
            setUpdateAvailable(true)
          }
        })
      })
    })

    return () => {
      sw.removeEventListener('controllerchange', onControllerChange)
    }
  }, [])

  // ── Undo toast when items are deleted ───────────────────────────────
  useEffect(() => {
    if (undoState) {
      const itemNames = undoState.items.map(i => i.name).join(', ')
      toast(
        `${undoState.items.length} Item(s) gelöscht: ${itemNames}`,
        'info',
        { label: 'Rückgängig', onClick: undoDelete },
      )
    }
  }, [undoState, undoDelete, toast])

  // ── Gewählter Reisetag: Tag-Screen und Reiseplan teilen ihn ────────
  // Persistiert wird ein ISO-Datum mit Tages-Stempel — ein von gestern
  // gemerkter Tag wäre heute der falsche Einstieg.
  const tripDayList = useMemo(() => tripDays(), [])
  const [storedDay, setStoredDay] = usePersistedState<{ iso: string; stamp: string }>('fiesta_trip_day', {
    iso: '',
    stamp: '',
  })
  const dayStamp = isoDay(new Date())
  const dayIso = useMemo(() => {
    const remembered = tripDayList.find((d) => isoDay(d) === storedDay.iso)
    if (storedDay.stamp === dayStamp && remembered) return storedDay.iso
    const index = tripDay()
    return isoDay(tripDayList[index ? index - 1 : 0] ?? tripDayList[0])
  }, [storedDay, dayStamp, tripDayList])
  const handlePickDay = useCallback(
    (iso: string) => setStoredDay({ iso, stamp: dayStamp }),
    [setStoredDay, dayStamp],
  )

  // ── Bristol Modus (read-only via Event-Listener; SettingsScreen is the
  //    single writer for LS.bristolEnabled) ────────────────────────────
  const [bristolEnabled, setBristolEnabled] = useState(
    () => localStorage.getItem(LS.bristolEnabled) === 'true'
  )

  // Listen for bristol modus changes from SettingsScreen
  useEffect(() => {
    const handler = () => setBristolEnabled(localStorage.getItem(LS.bristolEnabled) === 'true')
    window.addEventListener('bristol-modus-change', handler)
    return () => window.removeEventListener('bristol-modus-change', handler)
  }, [])

  // ── Theme ──────────────────────────────────────────────────────────
  const [isDark, setIsDark] = useState(false)

  useEffect(() => {
    applyTheme()
    setIsDark(getResolvedTheme() === 'dark')
    const cleanup = initThemeListener()
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => setIsDark(getResolvedTheme() === 'dark')
    mql.addEventListener('change', handler)
    return () => {
      cleanup()
      mql.removeEventListener('change', handler)
    }
  }, [])

  // ── Online/offline: handle flush + toast ───────────────────────────
  useEffect(() => {
    if (isOnline && queueLength > 0) {
      toast(`Synchronisiere ${queueLength} offene Änderungen…`, 'info')
      flushQueue().then(({ success, failed }) => {
        if (failed > 0) {
          // Gescheiterte Ops liegen jetzt in der Dead-Letter-Ablage; der Nutzer
          // erfährt WAS und kann sie verwerfen, statt sie still zu verlieren.
          toast(
            `${failed} ${failed === 1 ? 'Änderung wurde' : 'Änderungen wurden'} nicht gesendet.`,
            'error',
            { label: 'Verwerfen', onClick: clearFailedOps },
          )
        } else if (success > 0) {
          toast(`${spanishSuccess()} Synchronisiert!`, 'success')
          // Kein zusätzliches fetchAll hier: der verzögerte 'online'-Refetch in
          // useListData holt die geflushten Ops mit, ein zweiter Komplett-Fetch
          // wäre bei Rückkehr ins Netz nur ein Burst von 8 Tabellen-Abfragen.
        }
      })
    }
  }, [isOnline, queueLength, flushQueue, toast])

  // Beim Start einmal darauf hinweisen, dass es ungesendete Änderungen gibt
  // (Dead Letter aus einer früheren Sitzung) — mit der Möglichkeit, sie zu verwerfen.
  const failedHintShownRef = useRef(false)
  useEffect(() => {
    if (failedCount <= 0) {
      // Wieder auf 0 (verworfen oder erneut in die Queue): den Hinweis neu
      // scharf stellen — sonst bliebe eine spätere Fehlschlag-Welle derselben
      // Sitzung stumm.
      failedHintShownRef.current = false
      return
    }
    if (failedHintShownRef.current) return
    failedHintShownRef.current = true
    toast(
      `${failedCount} frühere ${failedCount === 1 ? 'Änderung wurde' : 'Änderungen wurden'} nicht gesendet.`,
      'info',
      { label: 'Verwerfen', onClick: clearFailedOps },
    )
  }, [failedCount, toast])

  // ── Confetti when all shopping items are checked off ───────────────
  const prevAllCheckedRef = useRef(false)

  useEffect(() => {
    const allChecked = shoppingItems.length > 0 && checkedCount === shoppingItems.length
    // Only fire on transition false → true (not on initial load)
    if (allChecked && !prevAllCheckedRef.current) {
      fireConfetti()
    }
    prevAllCheckedRef.current = allChecked
  }, [checkedCount, shoppingItems.length])

  // ── Note: no early return here — hooks must stay above the main return.

  // ── Event handlers ─────────────────────────────────────────────────
  const handleToggleTheme = () => {
    toggleTheme()
    setIsDark(getResolvedTheme() === 'dark')
  }

  const handleSetAdminPassword = async (password: string) => {
    if (!list) return { error: 'Keine Liste geladen' }
    const { data, error } = await supabase.rpc('set_admin_password', {
      p_list_id: list.id,
      p_password: password,
    })
    if (error || !data) {
      // Fehler an den Aufrufer zurückgeben — der zeigt ihn im Formular an,
      // statt „gesetzt" zu behaupten.
      return { error: friendlyError(error ?? { message: 'Unbekannter Fehler' }) }
    }
    setList({ ...list, admin_password: 'hashed' })
    setAdminUnlocked(true)
    navigator.vibrate?.(10)
    return { success: true }
  }

  const handleChangeOwnPassword = async (oldPassword: string, newPassword: string) => {
    if (!participantId) return { error: 'Nicht angemeldet' }
    return changeParticipantPassword(participantId, oldPassword, newPassword)
  }

  const handleChangeAdminPassword = async (
    oldPassword: string,
    newPassword: string,
  ): Promise<{ success?: boolean; error?: string }> => {
    if (!list) return { error: 'Keine Liste geladen' }
    const { data, error } = await supabase.rpc('change_admin_password', {
      p_list_id: list.id,
      p_old_password: oldPassword,
      p_new_password: newPassword,
    })
    if (error) {
      return { error: error.message }
    }
    if (data?.error) {
      return { error: data.error }
    }
    if (data?.success) {
      toast('Admin-Passwort geändert!', 'success')
    }
    return data as { success?: boolean; error?: string }
  }

  const handleUnlockAdmin = async (password: string): Promise<boolean> => {
    if (!list) return false
    // Serverseitige Prüfung via RPC — Passwort bleibt auf dem Server
    const { data, error } = await supabase.rpc('verify_admin_password', {
      p_list_id: list.id,
      p_password: password,
    })
    if (error || !data) {
      return false
    }
    if (data) {
      setAdminUnlocked(true)
      navigator.vibrate?.(10)
      return true
    }
    return false
  }

  // ── Memoized callback wrappers for screen props ─────────────────────
  const handleNotesChange = useCallback(() => { if (list) fetchNotes(list.id) }, [list, fetchNotes])
  const handleShoppingItemsChange = useCallback(() => { if (list) fetchItems(list.id, 'shopping') }, [list, fetchItems])
  const handleBringItemsChange = useCallback(() => { if (list) fetchItems(list.id, 'bring') }, [list, fetchItems])
  const handleCategoriesChange = useCallback(() => { if (list) fetchCategories(list.id) }, [list, fetchCategories])
  const handleExpensesChange = useCallback(() => { if (list) fetchExpenses(list.id) }, [list, fetchExpenses])
  const handleQuotasChange = useCallback(() => { if (list) fetchExpenseQuotas(list.id) }, [list, fetchExpenseQuotas])
  const handleSettlementsChange = useCallback(() => { if (list) fetchSettlements(list.id) }, [list, fetchSettlements])
  const handleParticipantsChange = useCallback(() => { if (list) fetchParticipants(list.id) }, [list, fetchParticipants])

  // Stabile Prop-Callbacks statt Inline-Lambdas im JSX: neue Funktions-
  // Identitäten pro Render würden die memoisierten Screens (und Sheet/Nav)
  // bei jedem App-Update neu rendern. setState-Setter sind stabil, setTab
  // ist über useCallback([]) stabil.
  const handleOpenMore = useCallback(() => setMoreOpen(true), [])
  const handleCloseMore = useCallback(() => setMoreOpen(false), [])
  const handleOpenEmergency = useCallback(() => setEmergencyOpen(true), [])
  // Stabile Callbacks für memo(ListScreen)/Lazy-Screens: ein Inline-Lambda im
  // JSX würde die Memoisierung jedes Mal aushebeln.
  // Küche öffnet immer auf der Einkaufsliste (Alltagsfall). Rezepte sind ein
  // Tipp weiter — der Zustand wird bei jedem Aufruf zurückgesetzt. Segment und
  // Tab laufen gebündelt in denselben Übergangs-Commit („extra“).
  const openShopping = useCallback(() => {
    navigate('recipes', { extra: () => setKuecheSegment('shopping') })
  }, [navigate, setKuecheSegment])
  const handleCloseEmergency = useCallback(() => setEmergencyOpen(false), [])
  // ── Zurück-Taste (Android/Browser) ─────────────────────────────────
  // Statt die PWA zu schließen: einen Screen zurück, offene Blätter zuerst zu.
  const restoreNav = useCallback(
    (state: { tab: TabView; sheet: 'more' | 'emergency' | null }) => {
      setMoreOpen(state.sheet === 'more')
      setEmergencyOpen(state.sheet === 'emergency')
      navigate(state.tab)
    },
    [navigate],
  )
  const navSheet = moreOpen ? 'more' : emergencyOpen ? 'emergency' : null
  useBackNav({
    enabled: !!userName && !!list,
    tab,
    sheet: navSheet,
    onRestore: restoreNav,
  })

  const handleEnableBristol = useCallback(() => {
    localStorage.setItem(LS.bristolEnabled, 'true')
    window.dispatchEvent(new CustomEvent('bristol-modus-change'))
    setBristolEnabled(true)
  }, [])


  // ── Render ─────────────────────────────────────────────────────────
  const expenseCategories = useMemo(() => categories.filter(c => c.list_type === 'expense'), [categories])

  // Stabile Identität für BringScreen: ohne useMemo wäre persons bei jedem
  // App-Render ein neues Array und die memoisierte Pane renderte immer mit.
  const persons = useMemo(() => participants.map(p => p.name), [participants])


  // Wohin der Zurück-Pfeil zeigt: Unterseiten → Domäne, Blatt-Ziele → Heute.
  // Bristol gehört seit dem Hub-Kurzbefehl hierher — der Screen hat keinen
  // eigenen Zurück-Knopf, ohne diesen Eintrag käme man nur über die Nav zurück.
  const backTarget: TabView | null =
    tab === 'notes'
        ? 'plan'
        : tab === 'weather' || tab === 'settings'
          ? 'home'
          : tab === 'offen' || tab === 'recipes' || tab === 'quiz' || tab === 'plan' || tab === 'karte' || tab === 'bristol'
            ? 'home'
            : null



  if (restoringSession) return <BootSplash />

  return (
    <>
      {!userName || !list ? (
        <>
          <JoinScreen onJoin={handleJoin} />
        </>
      ) : (
    <div className="app">
      <header className="app-header">
        <div className="header-top">
          {/* Beide Zustände bleiben im DOM und blenden über (Stufe 3):
              der Zurück-Pfeil fährt ein, das Listen-Köpfchen gleitet zur Seite. */}
          <div className="header-slot">
            <button
              type="button"
              className={`header-back${backTarget ? ' is-on' : ''}`}
              onClick={() => backTarget && navigate(backTarget)}
              aria-hidden={!backTarget}
              tabIndex={backTarget ? undefined : -1}
            >
              <ArrowLeft size={18} strokeWidth={2} /> Zurück
            </button>
            <div className={`header-info${backTarget ? '' : ' is-on'}`} aria-hidden={!!backTarget}>
              <span className="header-name">
                <span className="header-flag">
                  <span className="header-flag-band red"></span>
                  <span className="header-flag-band yellow"></span>
                  <span className="header-flag-band red-bottom"></span>
                </span>
                {list.name}
              </span>
              <span className="header-user">
                {userName}
              </span>
            </div>
          </div>
        </div>
      </header>

      {!isOnline && (
        <div className="offline-banner" role="status">
          <WifiOff size={16} strokeWidth={2} /> Du bist offline — {queueLength > 0 ? `${queueLength} ${queueLength === 1 ? 'Änderung wird' : 'Änderungen werden'} synchronisiert` : 'Änderungen werden zwischengespeichert und später gesendet; Abstimmen im Reiseplan braucht Netz'}.
        </div>
      )}

      {updateAvailable && (
        <div className="update-banner" role="status" aria-label="Neue Version verfügbar">
          <span>Neue Version verfügbar</span>
          <button className="update-banner-btn" onClick={() => window.location.reload()}>
            Aktualisieren
          </button>
        </div>
      )}

      <main className="app-main">
        <div className="screen-stack">
          {visited.has('home') && (
            <ScreenPane id="home" active={tab === 'home'} direction={screenDir}>
          <MemoDay
            participantCount={participants.length}
            shoppingCount={shoppingItems.length}
            shoppingChecked={checkedCount}
            bringCount={bringItems.length}
            expenseTotal={expenseTotal}
            userBalance={userBalance}
            proposalCount={tripProposalCount}
            plan={tripPlan}
            weather={tripWeather}
            dayIso={dayIso}
            onPickDay={handlePickDay}
            onNavigate={navigate}
            onOpenShopping={openShopping}
            onEmergency={handleOpenEmergency}
            onRefresh={refreshAll}
          />
            </ScreenPane>
          )}
          {visited.has('plan') && (
            <ScreenPane id="plan" active={tab === 'plan'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <TripPlanScreen
              notesCount={notes.length}
              listId={list.id}
              userName={userName}
              isAdmin={isAdmin}
              dayIso={dayIso}
              onPickDay={handlePickDay}
              onNavigate={navigate}
            />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('offen') && (
            <ScreenPane id="offen" active={tab === 'offen'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <OpeningHoursScreen />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('karte') && (
            <ScreenPane id="karte" active={tab === 'karte'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <DayMapScreen dayIso={dayIso} plan={tripPlan} />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('recipes') && (
            <ScreenPane id="recipes" active={tab === 'recipes'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <KuecheScreen
              segment={kuecheSegment}
              onSegment={setKuecheSegment}
              items={shoppingItems}
              categories={shoppingCategories}
              listId={list.id}
              userName={userName}
              isLoading={isLoading}
              onItemToggle={toggleShoppingItem}
              onBatchToggle={batchToggleShoppingItems}
              onItemDelete={deleteShoppingItem}
              onItemChange={handleShoppingItemsChange}
              onReorder={reorderItems}
              onCategoriesChange={handleCategoriesChange}
              onOptimisticAdd={addPendingItem}
              onRefresh={refreshAll}
            />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('quiz') && (
            <ScreenPane id="quiz" active={tab === 'quiz'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <QuizScreen userName={userName} />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('notes') && (
            <ScreenPane id="notes" active={tab === 'notes'} direction={screenDir}>
          <MemoNotes
            listId={list.id}
            userName={userName}
            notes={notes}
            isLoading={isLoading}
            onNotesChange={handleNotesChange}
            onReorderNotes={reorderNotes}
            onToggleFavorite={toggleNoteFavorite}
          />
            </ScreenPane>
          )}
          {visited.has('bring') && (
            <ScreenPane id="bring" active={tab === 'bring'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <MemoBring
              items={bringItems}
              categories={bringCategories}
              listId={list.id}
              userName={userName}
              onItemToggle={toggleBringItem}
              onItemDelete={deleteBringItem}
              onItemChange={handleBringItemsChange}
              onReorder={reorderItems}
              onCategoriesChange={handleCategoriesChange}
              persons={persons}
            />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('expenses') && (
            <ScreenPane id="expenses" active={tab === 'expenses'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <MemoExpense
              expenses={expenses}
              expenseSplits={expenseSplits}
              expenseQuotas={expenseQuotas}
              listId={list.id}
              userName={userName}
              knownPersons={knownPersons}
              expenseCategories={expenseCategories}
              isLoading={isLoading}
              isAdmin={isAdmin}
              adminUnlocked={adminUnlocked}
              onAddPendingExpense={addPendingExpense}
              removePendingExpense={removePendingExpense}
              onExpensesChange={handleExpensesChange}
              onCategoriesChange={handleCategoriesChange}
              onQuotasChange={handleQuotasChange}
              settlements={settlements}
              onSettlementsChange={handleSettlementsChange}
            />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('bristol') && (
            <ScreenPane id="bristol" active={tab === 'bristol'} direction={screenDir}>
              {!bristolEnabled && (
          <BristolGate
            onEnable={handleEnableBristol}
          />
              )}
              {bristolEnabled && (
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <MemoBristol
              listId={list.id}
              userName={userName}
              isAdmin={isAdmin}
            />
          </Suspense>
          </ErrorBoundary>
              )}
            </ScreenPane>
          )}
          {visited.has('weather') && (
            <ScreenPane id="weather" active={tab === 'weather'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <MemoWeather userName={userName} dayIso={dayIso} plan={tripPlan} />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
          {visited.has('settings') && (
            <ScreenPane id="settings" active={tab === 'settings'} direction={screenDir}>
          <ErrorBoundary compact>
          <Suspense fallback={<TabLoader />}>
            <MemoSettings
              userName={userName}
              listName={list.name}
              onLeave={handleLeave}
              onRename={handleRename}
              listId={list.id}
              participants={participants}
              onParticipantsChange={handleParticipantsChange}
              isAdmin={isAdmin}
              adminUnlocked={adminUnlocked}
              hasAdminPassword={!!list.admin_password}
              onSetAdminPassword={handleSetAdminPassword}
              onUnlockAdmin={handleUnlockAdmin}
              onChangeOwnPassword={handleChangeOwnPassword}
              onChangeAdminPassword={handleChangeAdminPassword}
            />
          </Suspense>
          </ErrorBoundary>
            </ScreenPane>
          )}
        </div>
      </main>

      <BottomNav
        tab={tab}
        onNavigate={navigate}
        onMore={handleOpenMore}
        moreOpen={moreOpen}
      />

      <MoreSheet
        open={moreOpen}
        onClose={handleCloseMore}
        onNavigate={navigate}
        isDark={isDark}
        onToggleTheme={handleToggleTheme}
        onLeave={handleLeave}
        userName={userName}
      />

      <EmergencySheet open={emergencyOpen} onClose={handleCloseEmergency} />
    </div>
      )}
    </>
  )
}