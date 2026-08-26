-- Store customer-provided English name for Apple Account registration tasks.
-- Existing orders are kept intact; fields are nullable for history compatibility.

ALTER TABLE orders ADD COLUMN first_name TEXT DEFAULT NULL;
ALTER TABLE orders ADD COLUMN last_name TEXT DEFAULT NULL;

