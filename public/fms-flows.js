// FMS Workflows page (client 2026-11-05: "jitne bhi fms hai uska work flow design krke yha lgao
// taki in future mujhe dekhna hai to mai dekh saku ki kya condition lgai hui hai … simple rkhna").
// Plain-language map of every FMS: how it starts, each step (doer, due time, what to fill)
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
    fill: ['Dealer — must be picked from the list (Tally debtors + Dealer Master); typing only searches', 'At least 1 product, qty > 0 (rate optional, not negative)', 'CD / Discount % between 0 and 50', 'Order Type: 📦 New Order / ♻ Replacement (default New Order)'],
    notes: ['For a new dealer, add them to Dealer Master first', 'Rate below ₹20 and qty above 100 → "Are qty and rate swapped?"', 'Another order from the same dealer within 30 min → "Create a new order anyway?"', 'Ord-NNNN number; Old / New Counter is set automatically', '♻ Replacement order: not counted as a sale in Gross Profit / Salesman P&L (shown separately in GP Dealer-wise); can be changed later with ✏️ in order details', 'Team WhatsApp group gets "New order received" (items, total, CD, net)'],
  },
  steps: [
    { no: 1, name: 'Accounts is ok or not', doer: 'Accountant', due: '10 min', fill: 'Yes / No (+ reason)', cond: ['No → whole order CANCELLED'] },
    { no: 2, name: 'Good Check', doer: 'Niranjan (Warehouse)', due: '10 min', fill: 'Each item: Available / Not Available (+ available qty)',
      cond: ['Not Available → only that item is removed; all Not Available → order cancelled', 'Short stock → line reduced to available qty, the rest becomes a new order "Ord-XXXX-P1" — Accounts already OK, goes straight to Good Check ("Pending stock")'] },
    { no: 3, name: 'Call Made By CRM (Add More Order)', doer: 'Kavita', due: '10 min', fill: 'Done, or more items via "+ Add Order"', cond: ['New items start from Step 1 — the whole order waits until then'] },
    { no: 4, name: 'Make Bill', doer: 'Accountant', due: '10 min', fill: 'Bill No, Amount, Invoice (required), Bill Date',
      cond: ['Item name / rate / qty can be changed before billing (qty 0 = item removed)', 'WhatsApp to dealer: bill PDF + Google review link (if phone available)'] },
    { no: 5, name: 'Goods Takeout and Photo', doer: 'Niranjan', due: '30 min', fill: 'Doer name + Photo (required), video optional', cond: ['Stock is booked OUT at this step'] },
    { no: 6, name: 'Check physical stock with bill', doer: 'Aziz', due: '10 min', fill: 'Doer name' },
    { no: 7, name: 'Arrange Loader', doer: 'Kavita', due: '10 min', fill: 'Done only' },
    { no: 8, name: 'In / Out Entry', doer: 'Priyanka (SCCRR)', due: '10 min', fill: 'Done only' },
    { no: 9, name: 'Load Goods', doer: 'Niranjan', due: '30 min', fill: 'Loader name + Delivery By (optional)', end: true },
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
// ─────────────────────────────────────────────────────────────── SERVICE
{
  key: 'service', icon: '🛠️', title: 'Service FMS (Complaint)', page: 'service-fms',
  summary: 'Customer complaint → warranty → spare → assign mechanic → spare takeout → solve with OTP → spare return. Each product is a separate line (C-N-1, C-N-2).',
  start: {
    who: 'Service step doers, PC View users, mechanics or admin only',
    fill: ['Customer name + mobile', 'Ownership: Dealer Stock Piece / Customer Purchased Piece', 'At least 1 product + problem'],
    notes: ['Bill photo is optional for now; "No bill" = out of warranty, customer pays', 'Out of warranty → cannot save without ticking "customer will pay service charge"', 'Warranty uses the months in Product Master; Cooler Water Pump / Swing Motor = until 31 Dec of the purchase year', 'A complaint from the same mobile within 30 min → asks for confirmation', 'Urgent tick = shown at the top', 'Customer gets a "complaint registered" WhatsApp'],
  },
  steps: [
    { no: 1, name: 'Check Product in Warranty', doer: 'Service Mail', due: 'Complaint + TAT (after office hours → next morning)', fill: 'Yes / No', cond: ['Marked done automatically if warranty can be worked out or it is "No Bill"', 'Yes or No — both move forward'] },
    { no: 2, name: 'Spare Available?', doer: 'Niranjan', due: 'Step 1 + TAT', fill: 'Available / Need to be Purchased',
      cond: ['Need to be Purchased → complaint on HOLD until it is "Available"', 'Customer Purchased Piece cannot move forward without a bill photo (unless "No Bill" is selected)'] },
    { no: 3, name: 'Assign to Mechanic', doer: 'Ajiz Ji', due: 'Same day 6 PM', fill: 'Mechanic (required); Zone is set from the area', cond: ['Not possible without Step 2 "Available"'] },
    { no: 4, name: 'Takeout Spare', doer: 'Niranjan', due: 'Same day 5 PM', fill: 'At least 1 spare, qty 1+ (from the spare master list; only admin can add a new spare)', cond: ['The bill rule is checked here too'] },
    { no: 5, name: "Mechanic's Complaint Solve", doer: 'The assigned mechanic', due: 'Same day 6 PM', fill: '"Work done", spares used, Repair Status: Repaired at Location / Brought to Office',
      cond: ['Customer gets a 6-digit OTP on WhatsApp — done only when the mechanic enters the OTP', 'Admin can close without OTP (recorded as "Without OTP — admin")', 'Google review link is sent with the OTP'] },
    { no: 6, name: 'Check In/Out (Spare Return)', doer: 'Niranjan (store)', due: 'Solve + working days from the sheet', fill: 'Each spare: new returned + old returned (short = taken − new − old); for Out of Warranty, service charge + spare part amount ₹ → Ajay sir approval, approve = close', end: true,
      cond: ['Nothing short → done, complaint CLOSED', 'Cash for short items → "Pending Approval" (cash approver, default Ajay) → Approve = closed, Reject = fill again', 'Short and no cash → step stays pending until the piece is returned'] },
  ],
  rules: [
    'Planned time from the sheet formula: office hours in C1/D1, TAT in row 5; Sunday off; Steps 4-6 also skip the Holidays list',
    'Doer = "Step Doers". If a step has no doer, only admin / PC View can do it',
    'Send back to Assign: Assign doer, reason required (after Assign, before Solve)',
    'Mechanic transfer: Assign doer, before Solve',
    'Adding a new spare later: Takeout / Assign doer or the same mechanic, before Solve',
    'Send to Replacement: Assign / Takeout doer → entry in Replacement FMS, complaint ends',
    'Delete by admin only (reason required, can be restored). There is no Restart / Cancel',
    'Pending list to mechanic on WhatsApp — manual button',
  ],
},
// ─────────────────────────────────────────────────────────────── REPLACEMENT
{
  key: 'replacement', icon: '🔁', title: 'Replacement FMS', page: 'replacement-fms',
  summary: 'Defective goods come in from a customer / dealer → repair, exchange, credit note or return. The route depends on the category.',
  start: {
    who: 'Anyone with the Replacement page (or from Service FMS via "Send to Replacement" — Assign / Takeout doer)',
    fill: ['Party name', 'Item + quantity', 'Defect', 'At least 1 product photo (max 6)'],
    notes: ['If customer mobile is empty, the dealer\'s phone is taken from Dealer Master', 'Code = R-number (continues the old sheet\'s series)', 'If sent from Service FMS, the service complaint is closed'],
  },
  steps: [
    { no: 1, name: 'Diary Entry', doer: 'Priyanka', due: '4 hours after the form', fill: 'Diary No. + "sticker applied" tick', cond: ['If customer mobile is available, a "goods received" WhatsApp is sent (English + Hindi)'] },
    { no: 2, name: 'Ownership Check', doer: 'Priyanka', due: '4 hours', fill: 'Our product? Yes / No', cond: ['No → reason required → straight to Assign Delivery (15) → Handover (16) → closed "Returned"'] },
    { no: 3, name: 'Decide Category', doer: 'Priyanka', due: '4 hours', fill: 'Repair / Exchange / Credit Note (Goods Return) / Out of Warranty', cond: ['The category decides the route (see "Routes" below)'] },
    { no: 4, name: 'Warranty & Charges', doer: 'Priyanka / Aziz', due: '8 hours', only: 'Repair and Out of Warranty only', fill: 'In / Out of Warranty. If Out: reason, charges ₹, who was told the rate (Customer/Dealer), customer agreed Yes/No',
      cond: ['If the category is Out of Warranty, Out of Warranty must be selected here too', 'Customer declined (No) → no repair → Assign Delivery (15) → Handover (16) → Cash from Staff (17) if money was collected'] },
    { no: 5, name: 'Give to Mechanic', doer: 'Priyanka', due: '4 hours', fill: 'Mechanic + days needed (more than 0)' },
    { no: 6, name: 'Spare Issue', doer: 'Niranjan', due: '4 hours', fill: 'Spare item + qty, or "no spare issued" tick' },
    { no: 7, name: 'Repair & Test', doer: 'The mechanic it was given to', due: 'Mechanic\'s days × 24 hours', fill: '"Tested OK" tick' },
    { no: 8, name: 'Spare Takeout', doer: 'Mechanic', due: '4 hours', only: 'Only when a spare was issued', fill: 'Each spare: used + returned = quantity issued' },
    { no: 9, name: 'Spare Check', doer: 'Niranjan', due: '4 hours', fill: 'OK / Short (remark required for Short)', cond: ['Old records repaired before the spare steps existed skip 6, 8, 9'] },
    { no: 10, name: 'Instant Exchange', doer: 'Aziz', due: '6 hours after category', only: 'Exchange only', fill: 'New item from stock + where the old piece went: Reject Bin OR Stock (only one)' },
    { no: 11, name: 'Inform Dealer / Salesman', doer: 'Priyanka', due: '4 hours', only: 'Repair, Out of Warranty (agreed), Exchange', fill: 'Remark — who was told, and how', cond: ['Optional "ready" WhatsApp to customer + WhatsApp to salesman'] },
    { no: 12, name: 'Make Credit Note', doer: 'Accountant', due: '24 hours after category', only: 'Credit Note only', fill: 'Credit Note No. + photo/PDF (amount optional)' },
    { no: 13, name: 'Share Credit Note', doer: 'Accountant', due: '24 hours', only: 'Credit Note only', fill: 'WhatsApp screenshot' },
    { no: 14, name: 'To Check Goods', doer: 'Aziz (doer of the old "Check Returned Goods" step)', due: '4 hours after CN share', only: 'Credit Note only', fill: 'Each item: qty + Usable / Not usable', end: true,
      cond: ['Usable → IN in the IMS (Stock) register — the item must be in the IMS list', 'Not usable → Vendor Bin (sidebar) — "Clear Bin" there once sent to the vendor', 'Closes here — Credit Note has no handover', 'Old records (closed before 5-Nov-2026) stay closed as they are'] },
    { no: 15, name: 'Assign Delivery Person', doer: 'Priyanka', due: '4 hours', fill: 'Delivery user', cond: ['WhatsApp to that person: collect the OTP from the customer'] },
    { no: 16, name: 'Handover (OTP)', doer: 'Only that delivery person (or admin)', due: '48 hours', fill: 'Customer OTP (6 digits, valid 30 min). Optional: receiver, charges collected ₹, remark',
      cond: ['Wrong / expired OTP = rejected', 'Admin can close without OTP, but must enter the receiver\'s name', 'Customer gets a "delivered" WhatsApp'] },
    { no: 17, name: 'Cash from Staff', doer: 'Accountant', due: '24 hours after handover', only: 'Only when charges > 0 were collected at handover', fill: 'Staff name + amount', end: true },
  ],
  paths: [
    ['Repair / Out of Warranty (agreed)', '1 → 2 → 3 → 4 → 5 → 6 → 7 → (8) → 9 → 11 → 15 → 16 → (17)'],
    ['Out of Warranty (declined)', '1 → 2 → 3 → 4 → 15 → 16 → (17)'],
    ['Exchange', '1 → 2 → 3 → 10 → 11 → 15 → 16 → (17)'],
    ['Credit Note (Goods Return)', '1 → 2 → 3 → 12 → 13 → 14 (usable → IMS, defective → Vendor Bin) → closed'],
    ['Not our product', '1 → 2 → 15 → 16 → closed "Returned"'],
  ],
  rules: [
    'Admin picks each step\'s doer in "Step Doers" (names above are defaults). If a step has no doer, only admin can do it',
    'Time is counted in hours — day and night, no separate Sunday rule',
    'Steps happen in order only — a step that is not current cannot be done',
    'Cancel: admin or Diary / Check doer, reason required. There is no reopen option',
    'Who can see: admin + all step doers; others see only their own entries, or ones where they are the mechanic / delivery person',
  ],
},
// ─────────────────────────────────────────────────────────────── LEAD
{
  key: 'lead', icon: '🎯', title: 'Lead FMS', page: 'lead-fms',
  summary: 'New dealer / customer lead → call → salesman visit → order or new dealer (Onboarding).',
  start: {
    who: 'Anyone with the Lead page',
    fill: ['Lead type: Incoming / Outgoing', 'Shop or contact name', 'Mobile or visiting card photo'],
    notes: ['If an open lead already exists for the same mobile, a warning is shown (can still be created)', 'Market Visit lead = Outgoing; source "Market Visit", salesman = whoever added it', 'Source: Instagram / Facebook / Market Visit / Reference / Walk-in / Other', 'Code = L-number'],
  },
  steps: [
    { no: 1, name: 'Call + Send Catalogue', doer: 'SC-NBD', due: 'Day after creation (or on the next-call date)', fill: 'Call result; tick to send the latest catalogue PDF on WhatsApp',
      cond: ['Order received → closed "Order" (₹ optional)', 'No requirement → closed "No Requirement"', 'Send salesman / Send with sample → Step 2', 'Catalogue requested / Call later / No answer → Step 1 again on the next-call date (default tomorrow)'] },
    { no: 2, name: 'Fix Salesman Visit', doer: 'SC-NBD', due: 'Same day', fill: 'Visit date + salesman', cond: ['WhatsApp is sent to the salesman', 'Can be rescheduled even while the visit is pending'] },
    { no: 3, name: 'Salesman Visit', doer: 'The assigned salesman (or SC-NBD)', due: 'On the visit date', fill: 'Result; remark + photo optional',
      cond: ['Order received → closed "Order"', 'Not interested → closed "Not Interested"', 'New dealer → closed "Dealer Onboarded" + Onboarding form opens', 'Visit again → another visit on the date the salesman gives; no date → back to Step 2'], end: true },
  ],
  rules: [
    'Admin picks the doer for Steps 1 and 2 (SC-NBD); Step 3 = the assigned salesman',
    'Time is by date only — "1-2 days / same day" is only a label',
    'Cancel / Reopen: SC-NBD or admin only, reason required. Reopen = back to Step 1, due today',
    'Edit: SC-NBD, admin or whoever added the lead. Anyone working on it can add a note',
    'Status: Open (Call / Schedule / Visit) · Won (Order / Dealer Onboarded) · Lost (No Requirement / Not Interested) · Cancelled',
  ],
},
{
  key: 'onboarding', icon: '🤝', title: 'Dealer Onboarding', page: 'onboarding',
  summary: 'New dealer → documents + photos → entry in Dealer Master → welcome kit on WhatsApp.',
  start: {
    who: 'Admin, Lead page or Dealer page users (opens automatically on "New Dealer" in Lead)',
    fill: ['Shop, owner, mobile (must not be another dealer\'s number)', 'GST photo (or "No GST" tick)', '4-6 photos inside the shop + 1 outside', 'Cheque photo'],
  },
  steps: [
    { no: 1, name: 'Entry in Dealer Master', doer: 'Automatic', due: 'On save', fill: '—', cond: ['Created if the dealer is new, updated if it already exists', 'If linked to an open lead, the lead is closed "Dealer Onboarded"'] },
    { no: 2, name: 'Welcome Kit WhatsApp', doer: 'Automatic', due: 'On save', fill: '—', end: true,
      cond: ['Welcome text, service number, bank details, terms, warranty chart, payment QR, catalogues', 'Admin sets the files + text', 'If it fails, "FAILED" is shown — Resend button'] },
  ],
},
// ─────────────────────────────────────────────────────────────── PURCHASE / CHEQUE / VRL
{
  key: 'indent', icon: '📝', title: 'Purchase — Indent', page: 'purchase-fms',
  summary: 'Goods needed → indent → stock check → rate → (approval for ₹2 lakh+) → PO created and sent to vendor. Each item moves as a separate line.',
  start: {
    who: 'Admin or Purchase FMS page users ("+ New Indent")',
    fill: ['Indent Type: Finished Goods / Spare Part / Office Stationery / Housekeeping', 'Raised By', '1 to 50 items — each with Product, Qty (> 0), Vendor'],
    notes: ['Number = IND-000001…', 'An indent is shown at the step of its furthest-behind line'],
  },
  steps: [
    { no: 1, name: 'Check Stock', doer: 'Rajesh (Warehouse)', due: '1 hour', fill: 'In stock? Yes / No + quantity (empty = 0)', cond: ['Nothing is skipped even on "Yes" — it moves forward'] },
    { no: 2, name: 'Finalise Rate', doer: 'Narender (Accounts)', due: '1 hour', fill: 'Fresh / Old Rate, Final rate (> 0), Lead time in days (> 0)', cond: ['The last rate for the same product fills "Old Rate" automatically', 'Selecting "Old Rate" makes it the Final rate'] },
    { no: 3, name: 'Approval', doer: 'Ajay', due: '1 hour', only: 'Only when the value is ₹2 lakh or more (decided by the sheet)', fill: 'Approve (Yes) / Reject (No)',
      cond: ['Below ₹2 lakh → skipped ("not needed — under ₹2 lakh")', 'Reject → line closed "Rejected", does not move forward'] },
    { no: 4, name: 'Generate PO & Send', doer: 'Priyanka', due: '1 hour', fill: 'Select vendor + lines, qty, rate, GST % (default 18)', end: true,
      cond: ['Default delivery "Within 7 Days", payment "30 Days Credit"', 'Vendor GST starting with 08 / Rajasthan → CGST+SGST, otherwise IGST', 'PO-0001… number, PDF on Drive; once the PO number is set the line is done → moves to PO Follow-up', 'Send to the vendor yourself with the WhatsApp button (not automatic)'] },
  ],
  rules: [
    'Admin picks each step\'s doer in "Step Doers". If a step has no doer, anyone can do it',
    'Planned time comes from the Google Sheet formula — "1 hour" is only a label',
    'Admin can edit / delete an indent until a PO is created for any of its lines',
    'Product name cannot change after Check Stock',
    'Closed: PO created for every line, or rejected',
  ],
},
{
  key: 'po', icon: '📦', title: 'Purchase — PO Follow-up', page: 'purchase-fms',
  summary: 'PO created → follow-up with vendor → goods received (item-wise qty) → automatic stock IN.',
  start: {
    who: 'Automatic — a row per line in the "Purchase Fms" sheet as soon as the PO is created',
    fill: ['PO No, Indent, Vendor, Qty, Final Rate, Lead Time are filled automatically'],
    notes: ['A PO is only as far along as its furthest-behind line'],
  },
  steps: [
    { no: 1, name: 'Follow', doer: 'Priyanka', due: 'Every other day', fill: 'Remark + Next Followup date',
      cond: ['Every call can be logged until goods arrive (remark required) — updates all open lines', 'Vendors can update through vendor login: In Production / Ready to Dispatch / Dispatched (with qty)'] },
    { no: 2, name: 'Material Received', doer: 'Priyanka', due: 'Sheet formula (likely PO date + lead time)', fill: 'Each item: quantity received this time; receive date (today or earlier); Vendor Bill No. optional', end: true,
      cond: ['Not possible without Step 1', 'Partial receipts add up; Pending = ordered − received', 'Line closes when: received ≥ ordered, OR "Force Full Closed" = Yes (reason for closing required)', 'Received more than ordered → asks for confirmation first', 'Automatic stock IN — at the PO rate, from the receive date (force close with 0 qty = nothing)'] },
  ],
  rules: ['Planned date from the sheet formula', 'No automatic WhatsApp / alert', 'Closed: all lines of the PO closed'],
},
{
  key: 'cheque', icon: '🧾', title: 'Collection FMS', page: 'cheque-fms',
  summary: 'Salesman uploads the cheque photo → Accounts fills details + bank deposit → Pass or Bounce. Bounce means penalty + CRM follow-up.',
  start: {
    who: 'Salesman (cheque photo + note only). Accounts can also add it on the salesman\'s behalf',
    fill: ['Cheque photo'],
    notes: ['Code = CHQ-n'],
  },
  steps: [
    { no: 1, name: 'Fill Cheque Details', doer: 'Accounts', due: '2 hours', fill: 'Party, Cheque No, Cheque Date, Amount (> 0)', cond: ['Party mobile empty → number from dealer profile', 'Deposit date empty → same as Cheque date', 'The party\'s bounce-risk banner is shown'] },
    { no: 2, name: 'Bank Deposit', doer: 'Accounts', due: 'On the deposit date', fill: '"Deposited" + date', cond: ['Or Extend: new date + reason — the cheque stays at this step'] },
    { no: 3, name: 'Pass / Bounce', doer: 'Accounts', due: '6 PM the day after deposit', fill: 'Pass, or Bounce + reason (bank slip photo optional)',
      cond: ['Pass → closed (Cleared)', 'Bounce → 3 things open together: salesman alert, Step 4, Step 5', 'Bounce WhatsApp: to salesman + Step 4/5 doers; to the party in Hindi (tick on by default)'] },
    { no: 4, name: 'Bounce: Ledger & Penalty', doer: 'Accounts', due: '1 day after bounce', only: 'Bounce only', fill: '"Tally ledger entry done" tick; Penalty ₹ optional (empty = none)', cond: ['Stays open even after re-deposit'] },
    { no: 5, name: 'Bounce: CRM Follow-up', doer: 'CRM', due: 'Every 2 days', only: 'Bounce only', fill: 'What the party said (required)', end: true,
      cond: ['Next Followup → the given date or +2 days', 'Payment Received / New Cheque / Written Off → bounce closed', 'Re-deposit → back to Step 2 with a date (stays in bounce history)', 'Bounced again → penalty, follow-up and alert open again', 'Optional reminder WhatsApp to the party'] },
  ],
  rules: [
    'Salesman alert "inform the party" — only the salesman or admin can acknowledge it (immediately)',
    'Party risk: 3+ bounces in 365 days = HIGH ("Advance Cash / Online only") · 1-2 = watch. Warning banner only (Cheque + O2D New Order); the order is not blocked',
    'If a step has no doer, only admin can do it',
    'Cancel: Step 1 doer, reason required',
    'Closed: Cleared / Payment Received / New Cheque / Written Off (penalty also done) / Cancelled',
  ],
},
{
  key: 'vrl', icon: '↩️', title: 'Vendor Replacement Ledger', page: 'vendor-ledger',
  summary: 'Defective goods sent to vendor (challan) → follow-up → new goods / old returned / credit note → vendor statement.',
  start: {
    who: 'Vendor Replacement Ledger page users ("New Replacement Challan")',
    fill: ['Vendor', 'Spare parts / Finished goods', 'At least 1 item (name + qty > 0)', 'Photo or video of the defective goods'],
    notes: ['Optional: date, bill/challan no, reason, rate, GST, serial, follow-up person', 'Code = VRC-0001…'],
  },
  steps: [
    { no: 1, name: 'Follow-up with Vendor', doer: 'Follow-up person', due: 'No fixed time', fill: 'Remark (required), next date optional', cond: ['Can be done many times; first follow-up = done'] },
    { no: 2, name: 'Material / Credit Note Received', doer: 'Office staff', due: '—', fill: 'Each line: New goods / Old returned (remark) / Credit note (CN no.) — full or partial',
      cond: ['Pending = sent − settled; challan "Closed" when it reaches 0', 'More than pending → confirm + remark', 'The server also allows this before Step 1 (the order applies on screen only)'] },
    { no: 3, name: 'Vendor Statement Received', doer: 'Office staff', due: '—', only: 'After the challan is Closed', fill: 'Note + photo/PDF optional', end: true, cond: ['Only admin can undo'] },
  ],
  rules: [
    'Open challans older than 30 days are shown in red',
    'Vendors can post updates through vendor login: Under repair / New goods sent / Repaired and sent / Credit note issued — the actual receipt is entered by the office',
    'No WhatsApp, no automatic stock IN',
    'Cancel by admin only, reason required',
  ],
},
];
