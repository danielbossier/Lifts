import { useState } from 'react'

// Destructive action that takes two taps: the first swaps the button for Cancel / Confirm,
// the second (Confirm) runs onConfirm.
export default function ConfirmButton({ label, confirmLabel, onConfirm, className = 'danger-btn', small = false }) {
  const [armed, setArmed] = useState(false)

  if (!armed) {
    return (
      <button className={className} onClick={() => setArmed(true)}>
        {label}
      </button>
    )
  }

  return (
    <div className={`confirm-row ${small ? 'small' : ''}`}>
      <button className="confirm-cancel" onClick={() => setArmed(false)}>
        Cancel
      </button>
      <button
        className="confirm-go"
        onClick={() => {
          setArmed(false)
          onConfirm()
        }}
      >
        {confirmLabel}
      </button>
    </div>
  )
}
