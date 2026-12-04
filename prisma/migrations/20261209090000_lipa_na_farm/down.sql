-- Only safe before any live Lipa na FARM payment exists: held funds are tracked
-- in wallets.locked_balance against these rows.
DROP TABLE IF EXISTS "lipa_recipients";
DROP TABLE IF EXISTS "lipa_payments";
