-- Seed data for the review probe. Deliberately full of NULLs, JSON nulls, empty
-- arrays, arrays with NULL elements, empty and unbounded ranges, childless
-- parents and one empty table (audit_log).

insert into clinics (code, name, location, opened_on, closed_on, opening_time, closing_time, ip_allow, settings, timezone) values
  ('MAIN', 'Main Street Clinic', row('1 Main St', 'Springfield', '11111'), '2001-03-01', null, '08:00', '18:00', '10.0.0.0/8', '{"beds": 12, "labs": ["blood", "xray"], "director": null}', 'UTC'),
  ('EAST', 'East Side Practice', row('9 East Rd', null, null), '2010-06-15', '2020-12-31', '09:30', null, null, '{}', 'Europe/Oslo'),
  ('WEST', 'West Walk-in', null, '2015-01-01', null, '00:00', '24:00', '192.168.1.0/24', 'null', 'UTC'),
  ('NONE', 'Unstaffed Annex', row(null, null, null), '2023-09-09', null, '08:00', null, null, '[]', 'UTC');

insert into staff (clinic_id, manager_id, full_name, email, role, specialties, languages, hired_at, left_on, salary, shift_length, badge, active) values
  (1, null, 'Dr. Grace Hopper', 'grace@clinic.test', 'physician', '{cardiology,internal}', '{en,de}', '2005-01-01 08:00+00', null, 9500.00, '8 hours', '00000000-0000-4000-8000-000000000001', true),
  (1, 1, 'Dr. Alan Turing', 'alan@clinic.test', 'physician', '{}', '{en,NULL}', '2012-05-05 08:00+00', null, 8700.50, '10 hours', '00000000-0000-4000-8000-000000000002', true),
  (2, 1, 'Nurse Joy', null, 'nurse', '{pediatrics}', null, '2015-09-01 07:00+00', '2021-01-31', 4100.00, null, '00000000-0000-4000-8000-000000000003', false),
  (1, 2, 'Katherine Johnson', 'kj@clinic.test', 'technician', '{radiology,NULL}', '{}', '2018-03-12 09:00+00', null, null, '6 hours 30 minutes', '00000000-0000-4000-8000-000000000004', true),
  (null, 2, 'Locum Lee', null, 'physician', '{}', null, '2022-11-11 11:11+00', null, null, null, '00000000-0000-4000-8000-000000000005', true),
  (3, null, 'Sam Solo', 'sam@clinic.test', 'receptionist', '{}', '{en}', '2019-07-07 07:07+00', '2019-12-31', 2500.00, '4 hours', '00000000-0000-4000-8000-000000000006', false),
  (3, 6, 'Temp Tess', null, 'receptionist', '{}', '{NULL}', '2023-01-01 00:00+00', null, 0.00, '0', '00000000-0000-4000-8000-000000000007', true);

insert into patients (mrn, given_name, family_name, sex, born_on, died_on, email, phone, home, allergies, tags, profile, intake, primary_staff_id, registered_at, last_seen, photo, last_ip, external_ref, weight_kg, height_cm, priority) values
  ('M-0001', 'Ada', 'Lovelace', 'female', '1985-12-10', null, 'ada@example.test', '+1-555-0100', row('12 Byron Ln', 'London', 'N1'), '{penicillin,latex}', '{vip,chronic}', '{"a": null, "n": 3, "tags": ["x", null, "y"], "contact": {"phone": "555", "email": null}}', '{"x": null, "a": {"b": 1}}', 1, '2020-01-02 10:00+00', '2024-02-11 10:15', '\xdeadbeef', '10.1.2.3', '11111111-1111-4111-8111-111111111111', 61.5, 168, 2),
  ('m-0001', 'Bram', 'Stoker', 'male', '1947-11-08', '2022-04-20', null, null, row('1 Castle Rd', null, null), '{}', '{}', '{"a": 1, "n": 0, "tags": []}', 'null', 1, '2019-05-05 12:00+00', '2022-04-01 09:00', null, null, null, 80, 181.5, 0),
  ('M-0003', 'Chidi', 'Anagonye', 'male', '1990-04-01', null, 'chidi@example.test', '555-0103', null, null, '{new}', 'null', null, 3, '2021-08-08 08:08+00', null, '\x', '192.168.1.77', '33333333-3333-4333-8333-333333333333', null, 175, 1),
  ('M-0004', 'Dana', 'Scully', 'female', '1964-02-23', null, 'dana@example.test', null, row(null, null, null), '{NULL}', '{vip,NULL}', null, '[1, null]', 2, '2022-02-02 02:02+00', '2024-03-03 03:03', null, '::1', '44444444-4444-4444-8444-444444444444', 58.25, null, 5),
  ('M-0005', 'Eli', 'Vance', null, '2001-07-30', null, null, '+47 900 00 000', row('5 Fjord Gt', 'Oslo', '0150'), '{pollen,NULL,dust}', '{}', '{}', '{}', null, '2023-03-03 13:30+00', null, null, null, null, 72, 180, 0),
  ('M-0006', 'Fay', 'Wray', 'other', '1907-09-15', '2004-08-08', 'fay@example.test', '555-0106', null, null, '{legacy}', '{"contact": null, "tags": [null], "n": 2.5}', '{"x": 1}', 1, '2000-01-01 00:00+00', '2004-08-01 12:00', '\x00ff', '10.9.9.9', '66666666-6666-4666-8666-666666666666', 50, 160, 3),
  ('M-0007', 'Gus', 'Fring', 'male', '1958-01-01', null, null, null, null, '{}', '{}', '{"a": "str", "contact": {"phone": null}}', null, 5, '2024-01-01 00:00+00', null, null, null, null, null, null, 0),
  ('M-0008', 'Hal', 'Nine', null, '1992-01-12', null, null, null, null, null, '{}', null, null, null, '2024-06-06 06:06+00', null, null, null, null, null, null, 0);

insert into rooms (clinic_id, room_no, label, capacity, equipment, floor_area) values
  (1, 1, 'Exam A', 2, '{scale,otoscope}', 12.50),
  (1, 2, null, 1, '{}', null),
  (1, 3, 'Imaging', 4, '{xray,NULL}', 30.00),
  (2, 1, 'Exam East', 2, '{scale}', 9.75);

insert into visits (patient_id, staff_id, clinic_id, room_no, status, scheduled_for, slot, checked_in_at, duration, reason, vitals, fee, paid) values
  (1, 1, 1, 1, 'completed', '2024-01-10 09:00+00', '[2024-01-10 09:00+00,2024-01-10 09:30+00)', '2024-01-10 08:55+00', '30 minutes', 'checkup', '{"bp": {"sys": 120, "dia": null}, "hr": 60}', 50.00, true),
  (1, 2, 1, 2, 'completed', '2024-02-11 10:00+00', '[2024-02-11 10:00+00,)', '2024-02-11 10:05+00', '45 minutes', 'flu', '{"bp": null, "hr": null}', 75.50, false),
  (1, null, 1, null, 'scheduled', '2030-01-01 09:00+00', null, null, null, null, null, 0, null),
  (2, 1, 1, 1, 'cancelled', '2022-03-01 14:00+00', 'empty', null, null, 'follow-up', 'null', 0, null),
  (2, 3, 2, 1, 'completed', '2020-10-10 10:10+00', '(,)', '2020-10-10 10:00+00', '1 hour', null, '{}', 120.00, true),
  (3, 3, 2, null, 'no_show', '2020-11-11 11:11+00', '(,2020-11-11 12:00+00)', null, null, null, null, 15.00, false),
  (4, 2, 1, 3, 'checked_in', '2024-03-03 03:00+00', '[2024-03-03 03:00+00,2024-03-03 04:00+00]', '2024-03-03 03:03+00', null, 'x-ray', '{"hr": 72}', 200.00, null),
  (4, 2, 1, 3, 'completed', '2023-03-03 03:00+00', null, '2023-03-03 03:01+00', '20 minutes', 'x-ray', '{"hr": 70, "bp": {"sys": null}}', 200.00, true),
  (5, null, 3, null, 'scheduled', '2031-05-05 05:05+00', 'empty', null, null, null, null, 0, null),
  (6, 4, 1, 2, 'completed', '2004-07-07 07:07+00', null, '2004-07-07 07:00+00', '15 minutes', 'checkup', 'null', 50.00, true),
  (6, 1, 1, 1, 'completed', '2004-08-01 12:00+00', '[2004-08-01 12:00+00,2004-08-01 12:30+00)', '2004-08-01 11:59+00', '30 minutes', 'checkup', '{"hr": 55}', 50.00, false),
  (7, 5, 1, null, 'scheduled', '2030-02-02 02:02+00', null, null, null, 'intake', null, 0, null);

insert into diagnoses (visit_id, code, description, severity, onset, confirmed) values
  (1, 'Z00.0', 'General examination', null, null, true),
  (1, 'I10', 'Hypertension', 'moderate', '2023-06-01', true),
  (2, 'J10.1', 'Influenza', 'low', '2024-02-09', true),
  (5, 'R51', null, null, null, false),
  (8, 'S52.5', 'Fracture of radius', 'high', '2023-03-02', true),
  (10, 'Z00.0', null, 'low', null, false),
  (11, 'I46.9', 'Cardiac arrest', 'critical', '2004-08-01', false);

insert into medications (name, generic_name, strength_mg, safe_range, storage_temp, forms, interactions, controlled, info) values
  ('Paracet', 'paracetamol', 500, '[0,4000]', '[2,25)', '{tablet,syrup}', '{}', false, '{"otc": true, "notes": null}'),
  ('Ibux', 'ibuprofen', 400, '[0,1200)', null, '{tablet,gel}', '{1,NULL}', false, 'null'),
  ('Morfin', 'morphine', 10.5, '(,)', '[15,25]', '{vial,NULL}', '{1,2}', true, '{}'),
  ('Placebex', null, null, 'empty', 'empty', '{}', null, false, '[]'),
  ('Tamiflu', 'oseltamivir', 75, '[75,)', '(,25)', '{capsule,powder}', null, false, '{"otc": false}'),
  ('Unused', null, 0, '[0,0]', null, '{tablet,patch}', '{}', true, 'null');

insert into prescriptions (visit_id, medication_id, dose_mg, per_day, valid, refills, instructions) values
  (1, 1, 500, 3, '[2024-01-10,2024-01-20)', 0, 'with food'),
  (2, 5, 75, 2, '[2024-02-11,2024-02-16)', 0, null),
  (2, 1, 1000, null, '[2024-02-11,)', 2, 'as needed'),
  (5, 3, 2.5, 4, 'empty', 0, null),
  (8, 2, 400, 3, '(,)', 1, 'after meals'),
  (8, 3, 5, null, '(,2023-04-01)', 0, null),
  (11, 4, 0.001, 1, '[2004-08-01,2004-08-02)', 0, null);

insert into lab_results (result_id, patient_id, visit_id, test_code, value, value_text, unit, reference, taken_at, reported_at, flags, raw) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 1, 1, 'HGB', 13.5, null, 'g/dL', '[12,16]', '2024-01-10 09:10+00', '2024-01-11 12:00+00', '{}', '{"v": 13.5, "machine": null}'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 1, 1, 'GLU', 7.9, 'high', 'mmol/L', '[4,7)', '2024-01-10 09:10+00', '2024-01-11 12:00+00', '{H}', '{"v": 7.9}'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 1, null, 'COVID', null, 'negative', null, null, '2023-12-24 18:00+00', null, null, 'null'),
  ('aaaaaaaa-0000-4000-8000-000000000004', 2, 5, 'HGB', 9.1, null, 'g/dL', '[13,17]', '2020-10-10 10:30+00', '2020-10-12 08:00+00', '{L,NULL}', null),
  ('aaaaaaaa-0000-4000-8000-000000000005', 4, 8, 'XRAY', null, null, null, 'empty', '2023-03-03 03:30+00', null, '{NULL}', '[null]'),
  ('aaaaaaaa-0000-4000-8000-000000000006', 6, null, 'TROP', 88, 'critical', 'ng/L', '(,14)', '2004-08-01 12:05+00', '2004-08-01 12:45+00', '{H,C}', '{"v": null}'),
  ('aaaaaaaa-0000-4000-8000-000000000007', 6, 11, 'HGB', 12, null, 'g/dL', '(,)', '2004-08-01 12:05+00', null, null, '{}');

insert into insurance_policies (policy_no, patient_id, insurer, coverage, copay, plan) values
  ('POL-1', 1, 'Acme Health', '[2020-01-01,2025-01-01)', 20.00, '{"tier": "gold", "dental": null}'),
  ('POL-2', 1, 'Globex', '[2024-06-01,)', null, 'null'),
  ('POL-3', 2, 'Acme Health', '(,2022-04-21)', 0, null),
  ('POL-4', 3, 'Initech', 'empty', null, '{}'),
  ('POL-5', 5, 'Globex', '(,)', 35.50, '{"tier": null}');

insert into devices (serial, clinic_id, room_no, kind, firmware, address, mac, calibrated_at, config) values
  ('SCALE-001', 1, 1, 'scale', '1.0.3', '10.0.1.10', '08:00:2b:01:02:03', '2024-01-01 00:00', '{"unit": "kg", "offset": null}'),
  ('BP-001', 1, 2, 'bp-cuff', null, '10.0.1.11/24', null, null, 'null'),
  ('XRAY-9', 1, 3, 'xray', '9.9', null, '08:00:2b:ff:ff:ff', '2023-06-30 12:00', null),
  ('SPARE-1', null, null, 'thermometer', null, null, null, null, '{}'),
  ('EAST-TH', 2, 7, 'thermometer', '0.1', '192.168.5.5', null, null, '{"unit": null}');

insert into readings (device_id, seq, taken_at, patient_id, metric, value, samples, payload) values
  (1, 1, '2024-01-10 08:56+00', 1, 'weight', 61.5, '{61.4,61.6}', '\x01'),
  (1, 2, '2024-02-11 10:01+00', 1, 'weight', 61.2, '{}', null),
  (1, 3, '2024-03-03 03:04+00', 4, 'weight', null, null, null),
  (1, 4, '2024-03-04 00:00+00', null, 'selftest', 0, '{0,NULL}', '\x'),
  (2, 1, '2024-01-10 08:58+00', 1, 'sys', 120, '{119,121,120}', null),
  (2, 2, '2024-01-10 08:58+00', 1, 'dia', null, '{NULL}', null),
  (2, 3, '2024-02-11 10:02+00', 1, 'sys', 135.5, null, '\xffff'),
  (3, 1, '2023-03-03 03:10+00', 4, 'dose', 0.02, '{0.02}', null),
  (3, 2, '2023-03-03 03:11+00', null, 'dose', 'NaN', '{NaN,Infinity}', null);
