export type Feedback = { type: 'success' | 'error'; message: string };

export function field(data: FormData, name: string) {
  return String(data.get(name) ?? '').trim();
}

export function failure(error: unknown, fallback: string): Feedback {
  return { type: 'error', message: error instanceof Error ? error.message : fallback };
}

export function FeedbackMessage({ feedback }: { feedback: Feedback | null }) {
  if (!feedback) return null;
  return (
    <p className={`action-feedback ${feedback.type}`} role={feedback.type === 'error' ? 'alert' : 'status'}>
      {feedback.message}
    </p>
  );
}
