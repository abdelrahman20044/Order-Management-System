-- Only writers that know the starting balance may set it. Upgraded rows stay NULL.
ALTER TABLE dbo.products ADD opening_stock int NULL
  CONSTRAINT CK_products_opening_stock CHECK (opening_stock BETWEEN 0 AND 1000000);
ALTER TABLE dbo.inventory_movements ADD
  adjustment_key varchar(128) COLLATE Latin1_General_100_BIN2 NULL,
  adjustment_result nvarchar(max) NULL;
GO
ALTER TABLE dbo.inventory_movements ADD CONSTRAINT CK_adjustment_receipt CHECK (
  (adjustment_key IS NULL AND adjustment_result IS NULL)
  OR (reason = 'ADJUSTMENT' AND adjustment_key IS NOT NULL
      AND LEN(adjustment_key) > 0 AND adjustment_result IS NOT NULL
      AND ISJSON(adjustment_result, OBJECT) = 1)
);
CREATE UNIQUE INDEX inventory_actor_key_idx
  ON dbo.inventory_movements(actor_id, adjustment_key) WHERE adjustment_key IS NOT NULL;
