-- SQL schema for the ChainLens Login page
-- This defines the users table for authentication and signup.

CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    remember_me BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP
    WITH
        TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP
    WITH
        TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Example user record (password should be hashed in real apps)
INSERT INTO
    users (
        full_name,
        email,
        password_hash,
        remember_me
    )
VALUES (
        'Satoshi Nakamoto',
        'name@domain.com',
        'hashed_password_here',
        FALSE
    );