import { useRef, useState } from 'react';

export type NativeQuestionField = { id: string; header: string; question: string; options: Array<{ label: string; description: string }>; isOther: boolean; isSecret: boolean };

// keep the complete answer set local until the operator explicitly submits it
export function NativeQuestionForm({ fields, pending, onAnswer }: { fields: NativeQuestionField[]; pending: boolean; onAnswer: (answers: Record<string, string>) => Promise<boolean> }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submission = useRef(false);
  const busy = pending || submitting || submitted;
  // require one valid explicit value for every native field
  const complete = fields.every(field => Object.hasOwn(values, field.id) && values[field.id]!.trim() !== '' && (field.options.length === 0 || field.isOther || field.options.some(option => option.label === values[field.id])));
  // update only the selected native field; no option is preselected
  const change = (id: string, value: string) => setValues(current => ({ ...current, [id]: value }));
  // wait for one server acceptance; native resolution removes the form from its workspace
  const submit = async () => {
    // block repeated events before React can paint the disabled state
    if (!complete || busy || submission.current) return;
    submission.current = true;
    setSubmitting(true);
    try {
      // retain accepted submissions as permanently single-shot
      if (await onAnswer(Object.fromEntries(fields.map(field => [field.id, values[field.id]!])))) setSubmitted(true);
      else submission.current = false;
    } catch (error) {
      submission.current = false;
      throw error;
    }
    finally { setSubmitting(false); }
  };
  return <div className="native-question-set">
    {fields.map(field => <fieldset className="native-question-field" key={field.id} disabled={busy}>
      <legend>{field.header || 'Question'}</legend>
      <p>{field.question}</p>
      {field.options.map(option => <label className="native-question-option" key={option.label}><input type="radio" name={`native-question-${field.id}`} checked={values[field.id] === option.label} onChange={() => change(field.id, option.label)} /><span>{option.label}{option.description && <small>{option.description}</small>}</span></label>)}
      {(field.options.length === 0 || field.isOther) && <input aria-label={field.options.length === 0 ? `${field.header || 'Question'} answer` : `${field.header || 'Question'} other answer`} type={field.isSecret ? 'password' : 'text'} autoComplete="off" maxLength={8192} placeholder={field.options.length === 0 ? 'Your answer' : 'Other answer'} value={field.options.some(option => option.label === values[field.id]) ? '' : values[field.id] ?? ''} onChange={event => change(field.id, event.target.value)} />}
    </fieldset>)}
    <button type="button" disabled={!complete || busy} onClick={() => void submit()}>Submit answer{fields.length > 1 ? 's' : ''}</button>
    {submitted && <p role="status">Answer accepted. Waiting for agent confirmation.</p>}
  </div>;
}
