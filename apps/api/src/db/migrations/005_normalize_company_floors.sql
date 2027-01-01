-- Agenment Migration 005: Normalize company floor numbers to contiguous 1..N, align desk slots & group labels, and enforce per-company floor uniqueness

-- 1. Compact any sparse or out-of-sequence department floors per company into contiguous 1..N
WITH ranked AS (
  SELECT
    id,
    company_id,
    floor_no AS old_floor_no,
    ROW_NUMBER() OVER (
      PARTITION BY company_id
      ORDER BY floor_no ASC, sort_order ASC, created_at ASC, id ASC
    )::int AS new_floor_no
  FROM departments
)
UPDATE departments d
SET floor_no = r.new_floor_no,
    sort_order = r.new_floor_no
FROM ranked r
WHERE d.id = r.id
  AND (d.floor_no IS DISTINCT FROM r.new_floor_no OR d.sort_order IS DISTINCT FROM r.new_floor_no);

-- 2. Re-align employee desk_slot floor prefix and omb_group_label to each department's real floor_no
UPDATE employees e
SET desk_slot = d.floor_no || 'F-' || COALESCE(
      NULLIF(regexp_replace(COALESCE(e.desk_slot, ''), '^[0-9]+F-', '', 'i'), ''),
      'A1'
    ),
    omb_group_label = d.floor_no || 'F-' || d.name,
    updated_at = NOW()
FROM departments d
WHERE e.department_id = d.id
  AND (
    e.desk_slot IS DISTINCT FROM (
      d.floor_no || 'F-' || COALESCE(
        NULLIF(regexp_replace(COALESCE(e.desk_slot, ''), '^[0-9]+F-', '', 'i'), ''),
        'A1'
      )
    )
    OR e.omb_group_label IS DISTINCT FROM (d.floor_no || 'F-' || d.name)
  );

-- 3. Ensure historical meeting floor references point to real floors within their company
UPDATE employee_meetings m
SET floor_no = COALESCE(
  (SELECT MAX(d.floor_no) FROM departments d WHERE d.company_id = m.company_id),
  1
)
WHERE NOT EXISTS (
  SELECT 1
  FROM departments d
  WHERE d.company_id = m.company_id AND d.floor_no = m.floor_no
);

-- 4. Enforce one department per physical floor per company at the database layer
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_company_floor_no
  ON departments (company_id, floor_no);
