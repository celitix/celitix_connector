-- Celitix Connector: full database schema (MySQL 8 / MariaDB 10.6+)
-- Combines all migrations: shopify_connector, woocommerce_connector, google_connector,
-- user_srno_int.
-- Run once on an EMPTY database. Every tenant table carries user_srno.

SET NAMES utf8mb4;

-- CreateTable
CREATE TABLE `stores` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_srno` INTEGER NOT NULL,
    `platform` VARCHAR(32) NOT NULL DEFAULT 'shopify',
    `shop_domain` VARCHAR(255) NOT NULL,
    `name` VARCHAR(255) NULL,
    `email` VARCHAR(255) NULL,
    `currency` VARCHAR(16) NULL,
    `timezone` VARCHAR(64) NULL,
    `auth_type` VARCHAR(32) NOT NULL,
    `client_id` VARCHAR(255) NULL,
    `client_secret_enc` TEXT NULL,
    `access_token_enc` TEXT NULL,
    `refresh_token_enc` TEXT NULL,
    `token_expires_at` DATETIME(3) NULL,
    `refresh_expires_at` DATETIME(3) NULL,
    `webhook_secret_enc` TEXT NULL,
    `scopes` VARCHAR(2000) NOT NULL DEFAULT '',
    `status` VARCHAR(32) NOT NULL DEFAULT 'active',
    `webhook_status` JSON NULL,
    `last_webhook_at` DATETIME(3) NULL,
    `enabled_events` JSON NOT NULL,
    `connected_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `stores_shop_domain_key`(`shop_domain`),
    INDEX `stores_user_srno_connected_at_idx`(`user_srno`, `connected_at`),
    UNIQUE INDEX `stores_id_user_srno_key`(`id`, `user_srno`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `oauth_states` (
    `state_hash` VARCHAR(64) NOT NULL,
    `user_srno` INTEGER NOT NULL,
    `platform` VARCHAR(32) NOT NULL DEFAULT 'shopify',
    `shop_domain` VARCHAR(255) NOT NULL,
    `pending_id` VARCHAR(64) NULL,
    `code_enc` TEXT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `oauth_states_pending_id_key`(`pending_id`),
    INDEX `oauth_states_user_srno_idx`(`user_srno`),
    INDEX `oauth_states_expires_at_idx`(`expires_at`),
    PRIMARY KEY (`state_hash`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `events` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_srno` INTEGER NOT NULL,
    `store_id` INTEGER NOT NULL,
    `webhook_id` VARCHAR(255) NOT NULL,
    `topic` VARCHAR(100) NOT NULL,
    `resource_id` VARCHAR(64) NULL,
    `customer_id` VARCHAR(64) NULL,
    `payload_enc` MEDIUMTEXT NOT NULL,
    `reference` VARCHAR(100) NULL,
    `source_name` VARCHAR(255) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `next_attempt_at` DATETIME(3) NOT NULL,
    `locked_at` DATETIME(3) NULL,
    `error` VARCHAR(500) NULL,
    `received_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `processed_at` DATETIME(3) NULL,

    INDEX `events_status_next_attempt_at_idx`(`status`, `next_attempt_at`),
    INDEX `events_user_srno_received_at_idx`(`user_srno`, `received_at`),
    INDEX `events_store_id_customer_id_idx`(`store_id`, `customer_id`),
    INDEX `events_store_id_resource_id_idx`(`store_id`, `resource_id`),
    UNIQUE INDEX `events_store_id_webhook_id_key`(`store_id`, `webhook_id`),
    UNIQUE INDEX `events_id_user_srno_key`(`id`, `user_srno`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `executions` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_srno` INTEGER NOT NULL,
    `event_id` INTEGER NOT NULL,
    `rule_id` INTEGER NOT NULL,
    `rule_name` VARCHAR(255) NOT NULL,
    `dedupe_key` VARCHAR(128) NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `detail` VARCHAR(500) NULL,
    `parameters` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `executions_rule_id_dedupe_key_status_idx`(`rule_id`, `dedupe_key`, `status`),
    INDEX `executions_user_srno_idx`(`user_srno`),
    UNIQUE INDEX `executions_event_id_rule_id_key`(`event_id`, `rule_id`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `messaging_settings` (
    `user_srno` INTEGER NOT NULL,
    `api_key_enc` TEXT NOT NULL,
    `waba_number` VARCHAR(20) NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`user_srno`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `message_rules` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_srno` INTEGER NOT NULL,
    `store_id` INTEGER NOT NULL,
    `event` VARCHAR(64) NOT NULL,
    `channel` VARCHAR(16) NOT NULL,
    `template` JSON NOT NULL,
    `variables` JSON NOT NULL,
    `conditions` JSON NOT NULL,
    `fingerprint` VARCHAR(64) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `tested_at` DATETIME(3) NULL,
    `last_status` VARCHAR(16) NULL,
    `last_event_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `message_rules_store_id_event_enabled_idx`(`store_id`, `event`, `enabled`),
    INDEX `message_rules_user_srno_idx`(`user_srno`),
    UNIQUE INDEX `message_rules_store_id_event_channel_fingerprint_key`(`store_id`, `event`, `channel`, `fingerprint`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `activity_logs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `user_srno` INTEGER NOT NULL,
    `store_id` INTEGER NULL,
    `shop_domain` VARCHAR(255) NULL,
    `level` VARCHAR(8) NOT NULL,
    `type` VARCHAR(32) NOT NULL,
    `message` VARCHAR(500) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `activity_logs_user_srno_created_at_idx`(`user_srno`, `created_at`),
    INDEX `activity_logs_shop_domain_idx`(`shop_domain`),
    INDEX `activity_logs_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `google_rows` (
    `user_srno` INTEGER NOT NULL,
    `store_id` INTEGER NOT NULL,
    `row_id` VARCHAR(200) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `hash` VARCHAR(64) NULL,
    `snapshot_enc` MEDIUMTEXT NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `google_rows_user_srno_idx`(`user_srno`),
    PRIMARY KEY (`store_id`, `row_id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `events` ADD CONSTRAINT `events_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `executions` ADD CONSTRAINT `executions_event_id_user_srno_fkey` FOREIGN KEY (`event_id`, `user_srno`) REFERENCES `events`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `message_rules` ADD CONSTRAINT `message_rules_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE `google_rows` ADD CONSTRAINT `google_rows_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
