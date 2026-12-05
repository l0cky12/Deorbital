-- A client secret the owner typed beside a client id, for a server whose sign-in asks for one (Google's, for one). It holds
-- AES-256-GCM ciphertext sealed to the owner and the server URL, never plaintext. No list, export or log reads it; only the
-- sign-in and the token renewal open it, to send it to that server's own token endpoint. A registered client has none.
ALTER TABLE mcp_clients ADD COLUMN client_secret BLOB;
