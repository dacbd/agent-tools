import { badRequest } from './result.js';

/**
 * Checks and encodes a name that becomes one segment of a URL path. These are
 * the rules Kubernetes uses for names, and they matter here: a pod named ".."
 * would otherwise turn "delete this pod" into "delete this namespace".
 */
export function segment(label: string, value: string): string {
  if (value === '' || value === '.' || value === '..' || /[/%]/.test(value)) {
    throw badRequest(`Invalid ${label} "${value}"`);
  }
  return encodeURIComponent(value);
}
