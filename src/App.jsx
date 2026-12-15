import { useState } from 'react'
import WorkoutView from './views/WorkoutView'
import HistoryView from './views/HistoryView'
import PRView from './views/PRView'
import SettingsView from './views/SettingsView'
import { beginEditSession, loadDraft, draftHasLoggedSets } from './data/storage'

const TABS = [
  { id: 'workout', label: 'Workout' },
  { id: 'history', label: 'History' },
  { id: 'records', label: 'Records' },
  { id: 'settings', label: 'Settings' },
]

export default function App() {
  const [activeTab, setActiveTab] = useState('workout')

  // Reopen a saved session in the Workout tab. Asks first if that would throw away an in-progress workout.
  function editSession(id) {
    const draft = loadDraft()
    if (draft?.editingSessionId !== id) {
      if (draftHasLoggedSets() && !window.confirm('Discard the workout in progress and edit this one instead?')) return
      beginEditSession(id)
    }
    setActiveTab('workout')
  }

  return (
    <div className="app">
      <main className="app-content">
        {activeTab === 'workout' && <WorkoutView />}
        {activeTab === 'history' && <HistoryView onEditSession={editSession} />}
        {activeTab === 'records' && <PRView />}
        {activeTab === 'settings' && <SettingsView />}
      </main>
      <nav className="tab-bar">
        {TABS.map(tab => (
          <button
            key={tab.id}
            className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>
    </div>
  )
}
