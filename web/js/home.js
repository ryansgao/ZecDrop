// The landing page (design Z2 G1): it starts on the amount, as zec2url, and hands it to the send page (/s), which asks
// for the X account next (#mode=x&a=…, FORMAT-v1 §6 send link) or, by the quiet link, makes a card sent as a link
// (#a=…). Without this script the two links still open /s, with no amount filled in.
import { aboveDust, normAmount } from './util.js';

const $ = (id) => document.getElementById(id);
const UNIT = 'testnet ZEC'; // the site is testnet (the page's header says so); /s shows the network's own unit

/** The amount typed, or null after saying what is wrong with it (nothing typed counts as wrong: the amount is the task). */
function amountOrSay() {
  const a = normAmount($('amount').value);
  const why = !a ? `Enter an amount in ${UNIT}, up to 8 decimals.` : !aboveDust(a) ? `The smallest card is 0.0001 ${UNIT}.` : '';
  $('amount-error').textContent = why;
  $('amount-error').hidden = !why;
  return why ? null : a;
}

function links() {
  const a = normAmount($('amount').value);
  $('next').href = a ? `/s#mode=x&a=${a}` : '/s#mode=x';
  $('by-link').href = a ? `/s#a=${a}` : '/s';
}

$('amount').addEventListener('input', () => {
  $('amount-error').hidden = true;
  links();
});
for (const id of ['next', 'by-link']) {
  $(id).addEventListener('click', (ev) => {
    if (!amountOrSay()) {
      ev.preventDefault();
      $('amount').focus();
    }
  });
}
$('amount').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') $('next').click();
});
links();
