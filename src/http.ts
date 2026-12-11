/** HTTP method classification shared by the executor (write blocking) and the recorder (side-effect evidence). */

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Anything but GET / HEAD / OPTIONS may change data on the server. */
export const isWriteMethod = (method: string): boolean => !READ_METHODS.has(method.toUpperCase());
