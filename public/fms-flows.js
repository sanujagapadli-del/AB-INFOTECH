// O2D workflow (⚙ → Workflow on the O2D page).
// Plain-language map of the FMS: how it starts, each step (doer, due time, what to fill)
// and the conditions written into the server code. Static text — when a rule changes in
// server.js, change it here too. Rendered by renderFmsFlows() in app.html.
//   step: { no, name, doer, due, fill, only (when this step applies), cond: [ 'If … → …' ], end (bool) }
window.FMS_FLOWS = [
// ─────────────────────────────────────────────────────────────── O2D
{
  key: 'o2d', icon: '🚚', title: 'O2D FMS (Order to Dispatch)', page: 'o2d-fms',
  summary: 'Dealer order → accounts OK → stock check → bill → goods takeout → loading. Each product line moves separately.',
  start: {
    who: 'Any logged-in user ("+ New Order"), unless the form is blocked',
    fill: ['Dealer — must be picked from the list (Tally debtors + Dealer Master); typing only searches', 'At least 1 product, qty > 0 (rate optional, not negative)', 'CD / Discount % between 0 and 50'],
    notes: ['For a new dealer, add them to Dealer Master first', 'Rate below ₹20 and qty above 100 → "Are qty and rate swapped?"', 'Another order from the same dealer within 30 min → "Create a new order anyway?"', 'Ord-NNNN number; Old / New Counter is set automatically', 'Team WhatsApp group gets "New order received" (items, total, CD, net)'],
  },
  steps: [
    { no: 1, name: 'Accounts is ok or not', doer: 'Admin', due: '10 min', fill: 'Yes / No (+ reason)', cond: ['No → whole order CANCELLED'] },
    { no: 2, name: 'Good Check', doer: 'Admin', due: '10 min', fill: 'Each item: Available / Not Available (+ available qty)',
      cond: ['Not Available → only that item is removed; all Not Available → order cancelled', 'Short stock → line reduced to available qty, the rest becomes a new order "Ord-XXXX-P1" — Accounts already OK, goes straight to Good Check ("Pending stock")'] },
    { no: 3, name: 'Call Made By CRM (Add More Order)', doer: 'Admin', due: '10 min', fill: 'Done, or more items via "+ Add Order"', cond: ['New items start from Step 1 — the whole order waits until then'] },
    { no: 4, name: 'Make Bill', doer: 'Admin', due: '10 min', fill: 'Bill No, Amount, Invoice (required), Bill Date',
      cond: ['Item name / rate / qty can be changed before billing (qty 0 = item removed)'] },
    { no: 5, name: 'Goods Takeout and Photo', doer: 'Admin', due: '30 min', fill: 'Doer name + Photo (required), video optional', cond: ['Stock is booked OUT at this step'] },
    { no: 6, name: 'Check physical stock with bill', doer: 'Admin', due: '10 min', fill: 'Doer name' },
    { no: 7, name: 'Arrange Loader', doer: 'Admin', due: '10 min', fill: 'Done only' },
    { no: 8, name: 'Update in Stock Register', doer: 'Admin', due: '10 min', fill: 'Done only' },
    { no: 9, name: 'Load Goods', doer: 'Admin', due: '30 min', fill: 'Loader name + Delivery By (optional)', end: true },
  ],
  rules: [
    'A step opens only when all previous steps are done and none is "No"',
    'Admin picks the doer in "Step Doers"; if a step has no doer, anyone can do it',
    'Planned time comes from the Google Sheet formula — 10 / 30 min is only a label',
    'Hold: admin / HOD / PC / step doer — "Stock not available" or "Other" (reason). No step can be done while on hold',
    'Cancel: same people, reason required; not after dispatch',
    'Restart: admin / PC only — all steps cleared, starts again from Step 1',
    'Items can be removed only before Make Bill (at least 1 item must remain)',
    'Delivered date is recorded separately (not in the future; only admin can undo)',
    'Closed: Step 9 done for every line, or cancelled',
  ],
},
];
