/** The line saying a write did not happen (see useSave); nothing while there is no error. */
export function SaveError({ error, className = "" }: { error: string | null; className?: string }) {
  if (!error) return null;
  return (
    <p role="alert" className={`text-sm text-red-600 dark:text-red-400 ${className}`}>
      {error}
    </p>
  );
}
