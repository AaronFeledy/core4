/**
 * Quote a MySQL or MariaDB identifier so the server reads exactly `value`, whatever it contains.
 * Backtick quoting is independent of `sql_mode`.
 */
export const quoteMysqlIdentifier = (value: string): string => `\`${value.replaceAll("`", "``")}\``;
