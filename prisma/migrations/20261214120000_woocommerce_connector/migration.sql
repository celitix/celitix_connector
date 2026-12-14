-- WooCommerce: each store signs its webhooks with its own secret (encrypted).
ALTER TABLE `stores` ADD COLUMN `webhook_secret_enc` TEXT NULL;
