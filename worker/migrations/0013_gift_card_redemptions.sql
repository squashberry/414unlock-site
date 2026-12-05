CREATE TABLE IF NOT EXISTS gift_card_redemptions (
 id TEXT PRIMARY KEY,reservation_id TEXT NOT NULL UNIQUE,code_hash TEXT NOT NULL UNIQUE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,amount INTEGER NOT NULL CHECK(amount>0),created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gift_card_redemptions_user_date ON gift_card_redemptions(user_id,created_at DESC);
CREATE TRIGGER IF NOT EXISTS gift_card_redemption_credit AFTER INSERT ON gift_card_redemptions
BEGIN
 UPDATE wallets SET balance=balance+NEW.amount,updated_at=NEW.created_at WHERE user_id=NEW.user_id;
 INSERT INTO wallet_transactions(id,user_id,kind,amount,balance_after,reference,description,created_at,created_by)
 SELECT lower(hex(randomblob(16))),NEW.user_id,'topup',NEW.amount,balance,'giftcard:'||NEW.code_hash,'414Unlock Gift Card redemption',NEW.created_at,'Game4Gambia'
 FROM wallets WHERE user_id=NEW.user_id;
END;
