-- SQL schema for the ChainLens Admin portal
-- Defines admin users and login history tracking.

CREATE TABLE IF NOT EXISTS admin_users (
    id SERIAL PRIMARY KEY,
    admin_name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'admin',
    created_at TIMESTAMP
    WITH
        TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_login_history (
    id SERIAL PRIMARY KEY,
    admin_id INTEGER REFERENCES admin_users (id),
    admin_name VARCHAR(255) NOT NULL,
    admin_email VARCHAR(255) NOT NULL,
    login_time TIMESTAMP
    WITH
        TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        ip_address VARCHAR(50) DEFAULT '127.0.0.1',
        status VARCHAR(50) NOT NULL DEFAULT 'SUCCESS'
);

-- Example admin account
INSERT INTO
    admin_users (
        admin_name,
        email,
        password_hash,
        role
    )
VALUES (
        'ChainLens Admin',
        'admin@chainlens.com',
        '$2b$10$g56JHng7Y8TW6CvMGUrN/uBmar1AlfcCpS1TxJUjbesDqYywAO3/W',
        'admin'
    );

-- Example login history records
INSERT INTO
    admin_login_history (
        admin_id,
        admin_name,
        admin_email,
        ip_address,
        status
    )
VALUES (
        1,
        'ChainLens Admin',
        'admin@chainlens.com',
        '192.168.1.22',
        'SUCCESS'
    ),
    (
        1,
        'ChainLens Admin',
        'admin@chainlens.com',
        '192.168.1.22',
        'SUCCESS'
    );