import {element as el,button} from './controls.mjs';

const tasks = [
	['Raise only YouTube’s short-term limit','Change its allowance from 40 to 50 minutes. Compare the saved version and your draft in Preview, then save. In History, check that only one setting changed.','youtube','Rules'],
	['Bring back only Discord’s daily limit','Turn on Daily limit with its existing 80 minutes per day. Check that the 45-second entry delay and hourly limit are still off, and that the morning block allowing access in the afternoon is unchanged.','discord','Rules'],
	['Find which limit runs out first','Use the preview with 35 minutes already used from the short-term limit and 3 minutes left in the daily limit. Identify what raising the short-term allowance can and cannot change. Try the interruption example, too.','youtube','Preview']
];
const prompts = [
	['Layout and three review tasks','Which edit or explanation was hard to find on desktop or at a narrow width?'],
	['Entry, repeat and return','Click to start a wait. If the wait requires focus, switching away cancels it. Multiple tabs for the same website count as one visit. A pending repeat interruption replaces an entry wait rather than adding another wait. Keep or change?'],
	['How time returns','The first counted use after a period ends starts a new period for first-use limits. Time earned while away returns gradually. Scheduled time additions add to unused time up to the maximum. Keep or change?'],
	['Shared limits and local time','If several websites use a shared allowance at once, count overlapping use only once. Overnight schedules use local calendar days. If a clock change skips a scheduled time addition, credit it at the next valid time; if the clock repeats the time, credit it once. Keep or change?'],
	['Upgrade and protection','When the old usage record doesn’t have exact times for a rolling limit, show the known amount used and the latest time it may stop counting. Ask before switching. Never turn on editing protection based on guesswork about old settings. What needs changing?']
];
const notes = new Map();
export function renderReview(root,navigate) {
	const guide = el('div',undefined,'card stack'); guide.append(el('h2','Try these three tasks'));
	for (const [i,[title,description,id,view]] of tasks.entries()) {
		const section=el('section',undefined,'review-task'); section.append(el('h3',`${i+1}. ${title}`),el('p',description),button(view==='Preview'?'Open usage preview':`Edit ${id==='youtube'?'YouTube':'Discord'}`,()=>navigate('site',id,view))); guide.append(section);
	}
	const worksheet=el('section',undefined,'card stack');worksheet.append(el('h2','Review decisions'));
	for(const [title,hint] of prompts) {
		const label=el('label',title,'review-question'), note=el('textarea'), help=el('small',hint); note.rows=2; note.value=notes.get(title)||'';note.addEventListener('input',()=>notes.set(title,note.value));label.append(help,note);worksheet.append(label);
	}
	const action=button('Download review notes',()=>{
		const md=['# GM4-57 prototype review',...prompts.map(([title])=>`## ${title}\n\n${notes.get(title)?.trim() || 'Not reviewed'}`)].join('\n\n');
		const url=URL.createObjectURL(new Blob([md],{type:'text/markdown;charset=utf-8'}));const link=el('a');link.href=url;link.download='GM4-57-prototype-review.md';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
	});const row=el('div');row.append(action,el('p','These proposals are not approved defaults. Notes stay in this tab until downloaded.','setting-help'));worksheet.append(row);root.append(guide,worksheet);
}
