package memories

import "database/sql"

// All is memoryService.getAllMemories({ limit: -1 }), for GET
// /api/data/export: every memory, newest first. (0 is the list's own limit,
// 100: a backup made with it left the older ones out without a word.)
func All(db *sql.DB) ([]any, error) {
	return allMemories(db, memFilter{}, -1, 0)
}
