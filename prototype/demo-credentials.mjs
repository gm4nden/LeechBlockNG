// These are friction controls for a local design preview, not browser security.
// Only the current settings need salted verifiers. History never needs them.
const iterations = 600000;
const prefix = `pbkdf2-sha256:${iterations}:`;
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const bytes = str => Uint8Array.from(str.match(/../g), pair => parseInt(pair, 16));
export function isPasswordVerifier(value) {
  return typeof value === 'string' && value.startsWith(prefix) && /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(value.slice(prefix.length));
}
async function verifier(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const result = await crypto.subtle.deriveBits({name:'PBKDF2', hash:'SHA-256', salt, iterations}, key, 256);
  return `${prefix}${hex(salt)}:${hex(new Uint8Array(result))}`;
}
export async function makePasswordVerifier(password) {
  if (!password) throw new Error('Enter a sample password first.');
  return verifier(password, crypto.getRandomValues(new Uint8Array(16)));
}
export async function passwordProofs(password, candidates) {
  if (!password) return [];
  const valid = [...new Set(candidates.filter(isPasswordVerifier))];
  const proofs = await Promise.all(valid.map(candidate => verifier(password, bytes(candidate.slice(prefix.length).split(':')[0]))));
  return valid.filter((candidate, i) => proofs[i] === candidate);
}
export function randomAccessCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => alphabet[byte % alphabet.length]).join('');
}
