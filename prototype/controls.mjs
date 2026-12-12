export function element(tag, text, cls) {
	const el = document.createElement(tag);
	if (text !== undefined) el.textContent = text;
	if (cls) el.className = cls;
	return el;
}
export function button(text, callback, cls) {
	const el = element('button',text,cls); el.type = 'button'; el.addEventListener('click',callback); return el;
}
// Native form backing for AppleCN's switch track and thumb. The input owns focus,
// checked state, disabled state and Space-key behavior, including inside fieldsets.
export function switchTrack(input) {
  const track = document.createElement('span');
  track.dataset.slot = 'switch';
  input.setAttribute('role', 'switch');
  const thumb = document.createElement('span');
  thumb.dataset.slot = 'switch-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  track.append(input, thumb);
  return track;
}
