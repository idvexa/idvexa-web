-- User service flow contact fields. Existing contact_type/contact_value remain for backward compatibility.
ALTER TABLE orders ADD COLUMN phone TEXT DEFAULT NULL;
ALTER TABLE orders ADD COLUMN email TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);
