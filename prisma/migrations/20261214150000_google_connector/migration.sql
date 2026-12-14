-- CreateTable
CREATE TABLE `google_rows` (
    `user_srno` VARCHAR(32) NOT NULL,
    `store_id` INTEGER NOT NULL,
    `row_id` VARCHAR(200) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `hash` VARCHAR(64) NULL,
    `snapshot_enc` MEDIUMTEXT NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `google_rows_user_srno_idx`(`user_srno`),
    PRIMARY KEY (`store_id`, `row_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `google_rows` ADD CONSTRAINT `google_rows_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
