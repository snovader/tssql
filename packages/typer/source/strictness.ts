// Where Postgres' functions and operators are NULL for inputs that are not, and where they are
// not NULL for inputs that are: the exceptions to strictness. The static typer (infer.ts) and the
// analysis of a described statement (nullability.ts) both follow them, so that they agree on what
// can be NULL. Each name is one that pg_proc gives the function, in builtins.json.

/**
 * Strict functions that are NULL for some inputs that are not: a missing key or element, no
 * match, a JSON null converted to SQL NULL, an unknown name. A strict function or operator
 * otherwise is NULL only for a NULL input. Named by pg_proc.proname, as an operator's oprcode is.
 */
export const strictButMayReturnNull = new Set([
    'array_length',
    'array_lower',
    'array_upper',
    'array_ndims',
    'array_position',
    'array_dims',
    'regexp_match',
    'regexp_substr',
    'regexp_instr',
    'jsonb_object_field',
    'jsonb_object_field_text',
    'jsonb_array_element',
    'jsonb_array_element_text',
    'jsonb_extract_path',
    'jsonb_extract_path_text',
    'jsonb_extract_path_op',
    'jsonb_extract_path_text_op',
    'json_object_field',
    'json_object_field_text',
    'json_array_element',
    'json_array_element_text',
    'json_extract_path',
    'json_extract_path_text',
    'json_extract_path_op',
    'json_extract_path_text_op',
    'jsonb_path_query_first',
    'jsonb_path_query_first_tz',
    'to_regclass',
    'to_regtype',
    'to_regproc',
    'to_regnamespace',
    'current_setting',
    'nullif',
    'jsonb_set_lax',
    // A JSON null converts to SQL NULL.
    'int2',
    'int4',
    'int8',
    'float4',
    'float8',
    'numeric',
    'bool',
    'jsonb_path_match',
    'jsonb_path_match_tz',
    'jsonb_path_match_opr',
    'uuid_extract_timestamp',
    'uuid_extract_version',
    'to_char',
    'txid_current_if_assigned',
    'pg_current_xact_id_if_assigned'
]);

/** Conversions that are NULL only from a JSON null: from other types they keep a value. */
export const castsThatKeepValues = new Set([
    'int2',
    'int4',
    'int8',
    'float4',
    'float8',
    'numeric',
    'bool'
]);

/** Of a range or multirange, NULL for an empty one or an unbounded side. */
export const rangeBounds = new Set(['lower', 'upper']);

/** Functions that are not strict, but give a value whatever their input. */
export const nonStrictButNotNull = new Set([
    'concat',
    'concat_ws',
    'format',
    'num_nulls',
    'num_nonnulls',
    'json_build_object',
    'jsonb_build_object',
    'json_build_array',
    'jsonb_build_array',
    'now',
    'statement_timestamp',
    'clock_timestamp',
    'transaction_timestamp',
    'random',
    'gen_random_uuid',
    'uuidv4',
    'uuidv7',
    'pg_backend_pid',
    'version',
    'current_database',
    'txid_current',
    'json_object',
    'jsonb_object'
]);

/** Set-returning functions whose rows can be NULL though their input is not. */
export const srfMayYieldNull = new Set([
    'unnest',
    'jsonb_array_elements_text',
    'json_array_elements_text',
    'regexp_split_to_table',
    'jsonb_to_recordset',
    'json_to_recordset'
]);

/** Window functions that are never NULL. */
export const windowNotNull = new Set([
    'row_number',
    'rank',
    'dense_rank',
    'percent_rank',
    'cume_dist',
    'ntile'
]);

/**
 * The A_Expr kinds that are NULL where an operand is: ANDed into WHERE, such a test rules out
 * the rows where a column it names is NULL.
 */
export const strictTests = new Set([
    'AEXPR_OP',
    'AEXPR_LIKE',
    'AEXPR_ILIKE',
    'AEXPR_SIMILAR',
    'AEXPR_IN',
    'AEXPR_BETWEEN',
    'AEXPR_NOT_BETWEEN',
    'AEXPR_OP_ANY'
]);
