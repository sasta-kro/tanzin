-- name: GetUserByNavidromeUsername :one
SELECT id, navidrome_username, display_name, role, status, created_at
FROM users
WHERE navidrome_username = $1
LIMIT 1;
