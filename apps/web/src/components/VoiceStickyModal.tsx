import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, X, StickyNote } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  onCreateStickies: (lines: string[]) => void;
}

interface SpeechRecLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export function VoiceStickyModal({ open, onClose, onCreateStickies }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const recRef = useRef<SpeechRecLike | null>(null);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    if (!open && dlg.open) {
      recRef.current?.stop();
      setListening(false);
      dlg.close();
    }
  }, [open]);

  function startListening() {
    setError(null);
    const ctor =
      (window as unknown as Record<string, new () => SpeechRecLike>).SpeechRecognition ||
      (window as unknown as Record<string, new () => SpeechRecLike>).webkitSpeechRecognition;
    if (!ctor) {
      setSupported(false);
      setError('Browser SpeechRecognition unavailable — type or paste phrases separated by newlines or periods.');
      return;
    }
    const rec = new ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.onresult = (ev) => {
      const parts: string[] = [];
      for (let i = 0; i < ev.results.length; i++) {
        parts.push(ev.results[i][0].transcript);
      }
      setTranscript(parts.join(' '));
    };
    rec.onerror = (ev) => {
      setError(`Mic error: ${ev.error}`);
      setListening(false);
    };
    rec.onend = () => setListening(false);
    recRef.current = rec;
    rec.start();
    setListening(true);
  }

  function stopListening() {
    recRef.current?.stop();
    setListening(false);
  }

  function handleAdd() {
    const items = transcript
      .split(/\n|[.!?]+|\s+and then\s+/i)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    if (items.length === 0) return;
    onCreateStickies(items);
    setTranscript('');
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      className="mirro-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <strong style={{ fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Mic size={18} color="#4f46e5" /> Voice to Sticky Notes
        </strong>
        <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      <p className="muted" style={{ margin: '0 0 12px', fontSize: 12.5 }}>
        Speak multiple ideas separated by pauses or periods — Mirro turns each thought into a synced sticky note on the canvas.
      </p>

      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        {!listening ? (
          <button className="btn btn-primary" onClick={startListening} disabled={!supported}>
            <Mic size={15} /> Start Recording
          </button>
        ) : (
          <button className="btn btn-danger" onClick={stopListening}>
            <MicOff size={15} /> Stop Recording
          </button>
        )}
        {listening && <span className="badge badge-danger">Listening...</span>}
      </div>

      {error && (
        <div style={{ marginBottom: 10, padding: 8, borderRadius: 6, background: 'var(--warning-soft)', color: 'var(--warning)', fontSize: 12 }}>
          {error}
        </div>
      )}

      <textarea
        className="textarea"
        rows={5}
        placeholder="Transcript appears here (or type notes separated by newlines or periods)..."
        value={transcript}
        onChange={(e) => setTranscript(e.target.value)}
      />

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={handleAdd} disabled={!transcript.trim()}>
          <StickyNote size={14} /> Add Sticky Notes
        </button>
      </div>
    </dialog>
  );
}
