/** Electron puts the name of its internal call in front of an error from the main process. */
export const errorText = (error: unknown): string =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')
    : 'Unknown error'
