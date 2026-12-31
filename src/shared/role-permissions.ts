/**
 * System roles and their permission mappings.
 * Used by both the seed script and tenant creation service
 * to bootstrap RBAC for every tenant.
 */

// Pharmacy has exactly TWO roles: `pharmacist` (operational counter — dispense,
// patient returns) and `pharmacy_admin` (full management — formulary, batches,
// recalls, purchase, reports, inventory). The legacy `pharmacy_technician` was
// folded into `pharmacist` (see backfill-pharmacy-roles.ts).
export const SYSTEM_ROLE_NAMES = [
  'super_admin', 'admin', 'doctor', 'patient', 'nurse', 'nurse_admin',
  'front_desk', 'lab_technician', 'lab_supervisor', 'radiology_admin', 'radiologist', 'pharmacist',
  'pharmacy_admin', 'inventory_manager',
  'billing_admin', 'cashier', 'insurance_staff', 'blood_bank_staff', 'hr_staff',
  // Gap #200/#298: the Counsellor portal had no role of its own, so only admins
  // could use it. The frontend role-modules map already keys on this slug.
  'counsellor',
  // Runs one hospital day to day: everything the hospital admin does there,
  // except managing staff accounts and roles (see managerPermissions below).
  'hospital_manager',
  // Item 025: the Medical Records Department. Merges duplicate patient files and
  // edits the self-registration form; reads patients and the MRD file register.
  'mrd_staff',
] as const;

export const PERMISSION_MODULES = [
  'auth', 'tenants', 'users', 'roles', 'departments', 'floors', 'wards', 'beds',
  'patients', 'appointments', 'visits', 'admissions', 'vitals', 'diagnoses',
  'progress_notes', 'nursing_notes', 'prescriptions', 'lab_orders', 'lab_reports',
  'imaging', 'pharmacy', 'inventory', 'billing', 'payments', 'insurance',
  'blood_bank', 'hr', 'notifications', 'tickets', 'reports', 'audit_logs', 'compliance',
  'forms', 'nurse_assignments', 'duty_rosters',
  // Moving an admitted patient — ward-to-ward, bed-to-bed, or handing the
  // consultant over. This used to ride on `admissions:create`, which also
  // grants admitting a patient, opening reservations and raising/cancelling
  // IP requests. Nursing needs to move a patient between wards without any of
  // that, so the transfer gets its own permission.
  'patient_transfers',
  // OT bookings. The clinical OT routes already gated on this name, but it was
  // never declared here so no RolePermission row could exist and every doctor
  // got "Missing permission: ot_requests:create".
  'ot_requests',
  // Counselling sessions and referrals (gap #200/#298). Its own module rather
  // than riding on appointments/visits: a counsellor must not be able to book
  // doctor slots, and a desk user with appointments:create must not be able to
  // run counselling. admin/super_admin get it through the all-modules grant.
  'counselling',
] as const;

export const PERMISSION_ACTIONS = ['create', 'read', 'update', 'delete', 'export', 'approve'] as const;

interface PermissionDef {
  module: string;
  action: string;
}

export function getRolePermissions(): Record<string, PermissionDef[]> {
  const allPermissions: PermissionDef[] = [];
  for (const mod of PERMISSION_MODULES) {
    for (const action of PERMISSION_ACTIONS) {
      allPermissions.push({ module: mod, action });
    }
  }

  // Hospital admin = full control of every module in their hospital (every
  // action on every module). Only platform-level `tenants` management is left to
  // super_admin — and those routes are role-gated anyway, so excluding it here
  // just keeps intent clear. Granting the whole set also means new modules are
  // covered automatically (no more per-feature permission gaps).
  const adminPermissions = allPermissions.filter((p) => p.module !== 'tenants');

  // Hospital Manager = the hospital admin's permissions, but staff accounts and
  // roles are view-only: no adding, editing, deactivating or deleting users,
  // and no creating or changing roles or their permissions. Changing roles had
  // to go too, or a manager could grant a role the right to add users, or
  // promote a staff member to admin, and get the powers back that way.
  const STAFF_ADMIN_MODULES = new Set(['users', 'roles']);
  const VIEW_ACTIONS = new Set(['read', 'export']);
  const managerPermissions = adminPermissions.filter(
    (p) => !STAFF_ADMIN_MODULES.has(p.module) || VIEW_ACTIONS.has(p.action),
  );

  return {
    super_admin: allPermissions,

    // Full control of every hospital module (see adminPermissions above).
    admin: adminPermissions,

    // Everything the admin does in their hospital, but staff and roles are
    // view-only (see managerPermissions above). Owner-only features are not
    // permissions at all: they check ownership, which a manager never has.
    hospital_manager: managerPermissions,

    doctor: [
      { module: 'patients', action: 'read' }, { module: 'patients', action: 'create' }, { module: 'patients', action: 'update' },
      { module: 'appointments', action: 'read' }, { module: 'appointments', action: 'create' }, { module: 'appointments', action: 'update' },
      { module: 'visits', action: 'read' }, { module: 'visits', action: 'create' }, { module: 'visits', action: 'update' },
      { module: 'admissions', action: 'read' }, { module: 'admissions', action: 'create' }, { module: 'admissions', action: 'update' },
      // Nursing still owns routine vitals rounds, but doctors examine patients
      // too and must be able to record and correct a reading themselves.
      // Every vital carries recordedBy, and corrections stay append-only, so
      // authorship is never ambiguous.
      { module: 'vitals', action: 'read' }, { module: 'vitals', action: 'create' }, { module: 'vitals', action: 'update' },
      { module: 'diagnoses', action: 'read' }, { module: 'diagnoses', action: 'create' }, { module: 'diagnoses', action: 'update' }, { module: 'diagnoses', action: 'delete' },
      { module: 'progress_notes', action: 'read' }, { module: 'progress_notes', action: 'create' }, { module: 'progress_notes', action: 'update' }, { module: 'progress_notes', action: 'approve' },
      // Read-only on nursing notes. The doctor has to be able to read what
      // nursing observed during the same encounter — without this the Nursing
      // Notes panel on the consultation page 403s and silently shows nothing.
      // Writing stays with nursing: these notes are their record, and the
      // doctor's own observations belong in progress_notes above.
      { module: 'nursing_notes', action: 'read' },
      // Moves a patient and accepts a consultant handoff addressed to them.
      { module: 'patient_transfers', action: 'create' }, { module: 'patient_transfers', action: 'approve' },
      { module: 'prescriptions', action: 'read' }, { module: 'prescriptions', action: 'create' }, { module: 'prescriptions', action: 'update' },
      { module: 'lab_orders', action: 'read' }, { module: 'lab_orders', action: 'create' }, { module: 'lab_reports', action: 'read' },
      { module: 'imaging', action: 'read' }, { module: 'imaging', action: 'create' },
      { module: 'billing', action: 'read' }, { module: 'payments', action: 'read' },
      { module: 'forms', action: 'read' }, { module: 'forms', action: 'create' }, { module: 'forms', action: 'approve' },
      // Doctors raise OT bookings and also run the theatre schedule, like the
      // OT desk (`approve` covers approving and scheduling). Managing the
      // theatres themselves stays with the hospital admin.
      { module: 'ot_requests', action: 'read' }, { module: 'ot_requests', action: 'create' },
      { module: 'ot_requests', action: 'update' }, { module: 'ot_requests', action: 'approve' },
    ],

    patient: [
      { module: 'patients', action: 'read' }, { module: 'appointments', action: 'read' }, { module: 'appointments', action: 'create' },
      { module: 'billing', action: 'read' }, { module: 'payments', action: 'read' },
      { module: 'lab_reports', action: 'read' }, { module: 'imaging', action: 'read' }, { module: 'prescriptions', action: 'read' },
      { module: 'forms', action: 'read' }, { module: 'forms', action: 'create' },
    ],

    nurse: [
      { module: 'patients', action: 'read' }, { module: 'patients', action: 'update' },
      { module: 'appointments', action: 'read' }, { module: 'appointments', action: 'update' },
      { module: 'visits', action: 'read' }, { module: 'visits', action: 'update' },
      { module: 'admissions', action: 'read' }, { module: 'admissions', action: 'update' },
      { module: 'patient_transfers', action: 'create' }, { module: 'patient_transfers', action: 'approve' },
      { module: 'vitals', action: 'read' }, { module: 'vitals', action: 'create' }, { module: 'vitals', action: 'update' },
      { module: 'diagnoses', action: 'read' },
      {module:'wards',action:'read'},
      // Read-through on OT bookings so the theatre list is visible here.
      { module: 'ot_requests', action: 'read' },
      { module: 'nursing_notes', action: 'read' }, { module: 'nursing_notes', action: 'create' }, { module: 'nursing_notes', action: 'update' },
      { module: 'progress_notes', action: 'read' },
      // §4.2 ward→pharmacy flow: the ward nurse enters the doctor's key-sheet
      // prescription into the system against the IP patient's MRN (create), and
      // advances/edits it (update). This is the order the pharmacy then receives.
      { module: 'prescriptions', action: 'read' }, { module: 'prescriptions', action: 'create' }, { module: 'prescriptions', action: 'update' },
      { module: 'lab_orders', action: 'read' }, { module: 'lab_reports', action: 'read' },
      { module: 'imaging', action: 'read' },
      { module: 'nurse_assignments', action: 'read' },
      // Read-only on the duty roster so the nurse dashboard can detect "what
      // shift am I on right now" from /hr/rosters/active and render rostered
      // hours instead of the hardcoded clock fallback.
      { module: 'duty_rosters', action: 'read' },
      { module: 'forms', action: 'read' }, { module: 'forms', action: 'create' }, { module: 'forms', action: 'approve' },
      // Shift handover notes (from-nurse → to-nurse) live under the
      // communication/notifications module — nurses must read, write and
      // acknowledge them at shift change.
      { module: 'notifications', action: 'read' }, { module: 'notifications', action: 'create' }, { module: 'notifications', action: 'update' },
    ],

    // Single nursing-management role. Owns nurse-to-doctor assignment,
    // ward/floor management, shift planning, and shift handover. Read-only
    // on clinical data — vitals/notes/prescriptions are written by `nurse`.
    nurse_admin: [
      // Clinical read-through (no writes — vitals are nurse-owned)
      { module: 'patients', action: 'read' },
      { module: 'appointments', action: 'read' },
      { module: 'visits', action: 'read' },
      { module: 'admissions', action: 'read' },
      // Bed/ward moves across the wards they run — the one clinical-adjacent
      // WRITE this role has, and it is a placement decision rather than a
      // treatment one.
      { module: 'patient_transfers', action: 'create' }, { module: 'patient_transfers', action: 'approve' },
      { module: 'vitals', action: 'read' },
      { module: 'diagnoses', action: 'read' },
      { module: 'nursing_notes', action: 'read' },
      { module: 'progress_notes', action: 'read' },
      { module: 'prescriptions', action: 'read' },
      { module: 'lab_orders', action: 'read' }, { module: 'lab_reports', action: 'read' },
      { module: 'imaging', action: 'read' },
      // Nurse-to-doctor / nurse-to-patient assignment lifecycle
      { module: 'nurse_assignments', action: 'create' }, { module: 'nurse_assignments', action: 'read' },
      { module: 'nurse_assignments', action: 'update' }, { module: 'nurse_assignments', action: 'delete' },
      { module: 'nurse_assignments', action: 'approve' },
      // Shift planning (full lifecycle)
      { module: 'duty_rosters', action: 'create' }, { module: 'duty_rosters', action: 'read' },
      { module: 'duty_rosters', action: 'update' }, { module: 'duty_rosters', action: 'delete' },
      { module: 'duty_rosters', action: 'approve' }, { module: 'duty_rosters', action: 'export' },
      // Ward / floor / bed management
      { module: 'departments', action: 'read' },
      { module: 'floors', action: 'create' }, { module: 'floors', action: 'read' },
      { module: 'floors', action: 'update' }, { module: 'floors', action: 'delete' },
      { module: 'wards', action: 'create' }, { module: 'wards', action: 'read' },
      { module: 'wards', action: 'update' }, { module: 'wards', action: 'delete' },
      { module: 'beds', action: 'create' }, { module: 'beds', action: 'read' },
      { module: 'beds', action: 'update' }, { module: 'beds', action: 'delete' },
      // Manage nursing staff records
      { module: 'users', action: 'read' },
      { module: 'hr', action: 'read' }, { module: 'hr', action: 'approve' }, { module: 'hr', action: 'export' },
      // Compliance / audit / reporting
      { module: 'compliance', action: 'read' }, { module: 'compliance', action: 'create' },
      { module: 'compliance', action: 'update' }, { module: 'compliance', action: 'approve' },
      { module: 'forms', action: 'read' }, { module: 'forms', action: 'approve' },
      { module: 'audit_logs', action: 'read' },
      { module: 'reports', action: 'read' }, { module: 'reports', action: 'create' }, { module: 'reports', action: 'export' },
      // Read-through on OT bookings so the theatre list is visible here.
      { module: 'ot_requests', action: 'read' },
      // Shift handover notes (owns shift handover per this role's remit).
      { module: 'notifications', action: 'read' }, { module: 'notifications', action: 'create' }, { module: 'notifications', action: 'update' },
    ],

    front_desk: [
      { module: 'patients', action: 'read' }, { module: 'patients', action: 'create' }, { module: 'patients', action: 'update' },
      { module: 'appointments', action: 'read' }, { module: 'appointments', action: 'create' }, { module: 'appointments', action: 'update' },
      // Front desk owns the admission counter per the SOW: take the
      // request, allocate ward/bed, generate the admission slip. They
      // need read-through on infrastructure and write on visits/admissions.
      { module: 'visits', action: 'read' }, { module: 'visits', action: 'create' }, { module: 'visits', action: 'update' },
      { module: 'admissions', action: 'read' }, { module: 'admissions', action: 'create' }, { module: 'admissions', action: 'update' },
      // Transfers moved off admissions:create onto their own permission; the
      // desk keeps exactly what it had.
      { module: 'patient_transfers', action: 'create' }, { module: 'patient_transfers', action: 'approve' },
      { module: 'floors', action: 'read' },
      { module: 'wards', action: 'read' },
      { module: 'beds', action: 'read' },
      // Read-through on OT bookings so the theatre list is visible here.
      { module: 'ot_requests', action: 'read' },
      // Front desk is the billing/cash counter — it owns IP billing end to end:
      // generate the bill (create), apply concessions (update), finalize it so
      // it becomes payable (approve), and collect (payments create). approve
      // also covers bill cancel / payment reversal / refund approval, which the
      // counter handles.
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'create' },
      { module: 'billing', action: 'update' }, { module: 'billing', action: 'approve' },
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' },
      { module: 'departments', action: 'read' },
      // Read-through on insurance so the front-desk reports screen (Insurance
      // Patient Bill report) and TPA-patient billing are visible at the counter.
      { module: 'insurance', action: 'read' },
      { module: 'forms', action: 'read' }, { module: 'forms', action: 'create' }, { module: 'forms', action: 'approve' },
    ],

    lab_technician: [
      { module: 'lab_orders', action: 'read' }, { module: 'lab_orders', action: 'update' },
      { module: 'lab_reports', action: 'read' }, { module: 'lab_reports', action: 'create' }, { module: 'lab_reports', action: 'update' },
      { module: 'patients', action: 'read' },
    ],

    // Lab Supervisor doubles as the lab's own ADMIN: they accept incoming
    // orders at the lab counter, which means raising the bill, collecting the
    // money and handing over a receipt — so they need the billing/payment
    // surface radiology_admin already had. Without payments:create the accept
    // dialog can price an order and then 403 on the collection.
    //
    // `users:read` is what lets them SEE the bench. Assigning work, the
    // technician filter on the work queue and the whole Workload tab all read
    // GET /users, which is gated on it — without it the request 403s and the
    // screens degrade to "no technicians exist" rather than to an error, so the
    // Assign-to dropdown silently offered nothing but "Leave unassigned".
    // radiology_admin has held this since the module was built, which is why
    // the identical dropdown worked there and not here.
    lab_supervisor: [
      { module: 'lab_orders', action: 'read' }, { module: 'lab_orders', action: 'create' }, { module: 'lab_orders', action: 'update' }, { module: 'lab_orders', action: 'approve' },
      { module: 'lab_reports', action: 'read' }, { module: 'lab_reports', action: 'create' }, { module: 'lab_reports', action: 'update' }, { module: 'lab_reports', action: 'approve' },
      // Item 054: download the report cards and the partner-lab statement.
      { module: 'lab_reports', action: 'export' },
      { module: 'patients', action: 'read' },
      { module: 'visits', action: 'read' },
      { module: 'users', action: 'read' },
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'create' },
      { module: 'billing', action: 'update' },
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' },
    ],

    // Radiologist (clinical role): receives orders that the radiology_admin
    // has already payment-verified, schedules slots, performs the study,
    // drafts the report, marks it complete (status=finalized). Cannot
    // publish — admin re-approves the finalized report and only then
    // is it visible to the patient. So `imaging:approve` lives on
    // radiology_admin/admin, NOT on radiologist (2026-05-27 flow change).
    radiologist: [
      { module: 'imaging', action: 'read' }, { module: 'imaging', action: 'create' },
      { module: 'imaging', action: 'update' },
      { module: 'patients', action: 'read' },
      // Read-through on linked modules so the radiologist UI can show the
      // ordering doctor, ward, visit context without separate fetch errors.
      { module: 'visits', action: 'read' },
      { module: 'appointments', action: 'read' },
      { module: 'lab_reports', action: 'read' },
      { module: 'reports', action: 'read' },
    ],

    // Radiology Admin (operational role): owns the whole radiology surface —
    // modality catalog, tariffs, scheduling, vendor purchases, billing
    // reconciliation, team workload, analytics. Mirrors the lab_supervisor
    // posture inside the radiology module. Does NOT replace the radiologist
    // (clinical sign-off stays with them).
    radiology_admin: [
      { module: 'imaging', action: 'create' }, { module: 'imaging', action: 'read' },
      { module: 'imaging', action: 'update' }, { module: 'imaging', action: 'delete' },
      { module: 'imaging', action: 'approve' }, { module: 'imaging', action: 'export' },
      { module: 'patients', action: 'read' },
      { module: 'visits', action: 'read' },
      { module: 'appointments', action: 'read' },
      { module: 'lab_orders', action: 'read' }, { module: 'lab_reports', action: 'read' },
      // Radiology-side billing review + inventory of contrast media / film.
      // billing create/update/delete let the admin manage imaging modalities
      // (service tariffs) in Settings.
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'create' },
      { module: 'billing', action: 'update' }, { module: 'billing', action: 'delete' },
      // Radiology now collects at its own counter when it accepts a study, so
      // it needs to be able to RECORD a payment, not merely read them.
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' },
      { module: 'inventory', action: 'read' }, { module: 'inventory', action: 'create' },
      { module: 'inventory', action: 'update' }, { module: 'inventory', action: 'approve' },
      { module: 'inventory', action: 'export' },
      { module: 'users', action: 'read' },
      { module: 'hr', action: 'read' },
      { module: 'audit_logs', action: 'read' },
      { module: 'reports', action: 'read' }, { module: 'reports', action: 'create' }, { module: 'reports', action: 'export' },
      { module: 'notifications', action: 'read' },
    ],

    // Operational counter: dispense (pharmacy:create), patient returns, and read
    // formulary/batches/prescriptions. NO approve (verify/recall/process-return/
    // flag-expired) and NO delete — those are pharmacy_admin only. Master/stock
    // management (formulary, categories, batches) is further blocked by the
    // assertPharmacyAdmin service guard even though create/update are granted
    // (create/update are needed for dispense + patient returns).
    pharmacist: [
      { module: 'pharmacy', action: 'read' }, { module: 'pharmacy', action: 'create' }, { module: 'pharmacy', action: 'update' },
      { module: 'prescriptions', action: 'read' }, { module: 'prescriptions', action: 'update' },
      { module: 'inventory', action: 'read' }, { module: 'patients', action: 'read' },
      // Settle a generated OP pharmacy bill at the counter (POST /billing/payments).
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' },
      // OT kit issue is raised against a scheduled surgery.
      { module: 'ot_requests', action: 'read' },
    ],

    // Full pharmacy management + the inventory module (suppliers, purchase
    // orders, stock, transfers, reports).
    pharmacy_admin: [
      { module: 'pharmacy', action: 'read' }, { module: 'pharmacy', action: 'create' }, { module: 'pharmacy', action: 'update' }, { module: 'pharmacy', action: 'delete' }, { module: 'pharmacy', action: 'approve' }, { module: 'pharmacy', action: 'export' },
      { module: 'prescriptions', action: 'read' }, { module: 'prescriptions', action: 'update' },
      { module: 'inventory', action: 'read' }, { module: 'inventory', action: 'create' }, { module: 'inventory', action: 'update' }, { module: 'inventory', action: 'delete' }, { module: 'inventory', action: 'approve' }, { module: 'inventory', action: 'export' },
      // Read departments + wards so the stock-transfer form can list them as
      // transfer source / destination.
      { module: 'departments', action: 'read' }, { module: 'wards', action: 'read' },
      { module: 'patients', action: 'read' }, { module: 'reports', action: 'read' }, { module: 'reports', action: 'export' },
      // Settle a generated OP pharmacy bill at the counter (POST /billing/payments).
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' },
      // OT kit issue is raised against a scheduled surgery.
      { module: 'ot_requests', action: 'read' },
    ],

    // Inventory module + the pharmacy drug-stock surfaces (Drug Catalog,
    // Formulary, Batches, GST) which now live under the Inventory module. The
    // pharmacy perms let those drug pages (backed by /pharmacy/* endpoints)
    // work for an inventory manager; clinical pharmacy flows (dispense, sales)
    // have no UI here.
    inventory_manager: [
      { module: 'inventory', action: 'read' }, { module: 'inventory', action: 'create' }, { module: 'inventory', action: 'update' },
      { module: 'inventory', action: 'delete' }, { module: 'inventory', action: 'approve' }, { module: 'inventory', action: 'export' },
      { module: 'pharmacy', action: 'read' }, { module: 'pharmacy', action: 'create' }, { module: 'pharmacy', action: 'update' },
      { module: 'pharmacy', action: 'delete' }, { module: 'pharmacy', action: 'approve' }, { module: 'pharmacy', action: 'export' },
      // Read departments + wards so the stock-transfer form can list them as
      // transfer source / destination.
      { module: 'departments', action: 'read' }, { module: 'wards', action: 'read' },
      { module: 'reports', action: 'read' },
    ],

    billing_admin: [
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'create' }, { module: 'billing', action: 'update' }, { module: 'billing', action: 'delete' }, { module: 'billing', action: 'approve' }, { module: 'billing', action: 'export' },
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' }, { module: 'payments', action: 'update' }, { module: 'payments', action: 'approve' },
      { module: 'patients', action: 'read' }, { module: 'insurance', action: 'read' }, { module: 'reports', action: 'read' },
    ],

    cashier: [
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'create' }, { module: 'billing', action: 'update' },
      { module: 'payments', action: 'read' }, { module: 'payments', action: 'create' }, { module: 'patients', action: 'read' },
    ],

    insurance_staff: [
      { module: 'insurance', action: 'read' }, { module: 'insurance', action: 'create' }, { module: 'insurance', action: 'update' }, { module: 'insurance', action: 'approve' }, { module: 'insurance', action: 'export' },
      { module: 'billing', action: 'read' }, { module: 'billing', action: 'update' },
      { module: 'patients', action: 'read' }, { module: 'admissions', action: 'read' },
    ],

    blood_bank_staff: [
      { module: 'blood_bank', action: 'read' }, { module: 'blood_bank', action: 'create' }, { module: 'blood_bank', action: 'update' }, { module: 'blood_bank', action: 'approve' },
      { module: 'patients', action: 'read' },
    ],

    hr_staff: [
      { module: 'hr', action: 'read' }, { module: 'hr', action: 'create' }, { module: 'hr', action: 'update' }, { module: 'hr', action: 'approve' }, { module: 'hr', action: 'export' },
      { module: 'users', action: 'read' }, { module: 'departments', action: 'read' }, { module: 'reports', action: 'read' },
      // Gap 300: HR owns the Duty Rosters screen ("Add shift"); the routes are
      // gated on duty_rosters:*, which hr_staff never had.
      { module: 'duty_rosters', action: 'read' }, { module: 'duty_rosters', action: 'create' },
      { module: 'duty_rosters', action: 'update' }, { module: 'duty_rosters', action: 'approve' },
    ],

    // Gap #200/#298: runs Counsellor Home — books, starts, completes and
    // cancels counselling sessions. patients:read is what the New Session
    // patient picker searches with; nothing clinical or financial beyond that.
    counsellor: [
      { module: 'counselling', action: 'read' }, { module: 'counselling', action: 'create' },
      { module: 'counselling', action: 'update' },
      { module: 'patients', action: 'read' },
    ],

    // Item 025: Medical Records. Corrects and merges patient files (the merge
    // itself is gated on the role, see MERGE_ROLES), keeps the MRD file
    // register (gated on admissions), and reads visits to see a file's history.
    mrd_staff: [
      { module: 'patients', action: 'read' }, { module: 'patients', action: 'update' },
      { module: 'admissions', action: 'read' }, { module: 'admissions', action: 'update' },
      { module: 'appointments', action: 'read' }, { module: 'visits', action: 'read' },
      { module: 'audit_logs', action: 'read' },
    ],
  };
}
