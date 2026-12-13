// Where Postgres' functions and operators are NULL for inputs that are not, and where they are
// not NULL for inputs that are: the exceptions to strictness. The static typer (infer.ts) and the
// analysis of a described statement (nullability.ts) both follow them, so that they agree on what
// can be NULL. Each name is one that pg_proc gives the function, in builtins.json.
//
// The two read a function's strictness differently. The static typer calls a strict function of
// Postgres' own NOT NULL over non-null arguments, unless strictMayReturnNull() says it may be.
// The analysis calls one NOT NULL only where strictNotNull lists it. Postgres' catalog and system
// functions give NULL for an object that isn't there, as obj_description(), has_table_privilege()
// and to_regrole() do, and others for a value such as infinity or NaN: too many to be sure of
// listing as exceptions. The exceptions are those that scripts/strictness-sweep.ts finds by
// calling every strict function of pg_catalog with edge values on PGlite, which leaves some out.
// test/strictness.test.ts calls each function of strictNotNull so.

/**
 * Whether a strict function may be NULL for some inputs that are not: a missing key or element,
 * no match, a JSON null converted to SQL NULL, an object that isn't there, NaN or infinity. A
 * strict function or operator otherwise is NULL only for a NULL input. Named by pg_proc.proname,
 * as an operator's oprcode is.
 */
export function strictMayReturnNull(name: string): boolean {
    // The statistics functions, for a backend or an object they have none of
    return strictButMayReturnNull.has(name) || name.startsWith('pg_stat_get_');
}

const strictButMayReturnNull = new Set([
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
    'current_setting',
    // NULL for an object that isn't there, as an OID of 0 or a name of none.
    'to_regclass',
    'to_regtype',
    'to_regtypemod',
    'to_regproc',
    'to_regprocedure',
    'to_regoper',
    'to_regoperator',
    'to_regnamespace',
    'to_regrole',
    'to_regcollation',
    'to_regdatabase',
    'obj_description',
    'col_description',
    'shobj_description',
    'pg_describe_object',
    'pg_get_serial_sequence',
    'pg_get_viewdef',
    'pg_get_indexdef',
    'pg_get_constraintdef',
    'pg_get_triggerdef',
    'pg_get_function_arguments',
    'pg_get_function_identity_arguments',
    'pg_get_function_result',
    'pg_relation_size',
    'pg_table_size',
    'pg_indexes_size',
    'pg_total_relation_size',
    'pg_relation_filenode',
    'pg_relation_filepath',
    'has_table_privilege',
    'has_any_column_privilege',
    'has_column_privilege',
    'has_sequence_privilege',
    'has_largeobject_privilege',
    'pg_xact_commit_timestamp',
    'pg_xact_commit_timestamp_origin',
    'pg_xact_status',
    'txid_status',
    'pg_basetype',
    'pg_get_acl',
    'pg_get_function_arg_default',
    'pg_get_function_sqlbody',
    'pg_get_functiondef',
    'pg_get_partition_constraintdef',
    'pg_get_partkeydef',
    'pg_get_replica_identity_index',
    'pg_get_ruledef',
    'pg_get_sequence_data',
    'pg_get_statisticsobjdef',
    'pg_get_statisticsobjdef_columns',
    'pg_get_statisticsobjdef_expressions',
    'pg_partition_root',
    'pg_index_has_property',
    'pg_index_column_has_property',
    'pg_indexam_has_property',
    'pg_indexam_progress_phasename',
    'pg_encoding_max_length',
    'pg_relation_is_publishable',
    'pg_stat_file',
    'pg_collation_is_visible',
    'pg_conversion_is_visible',
    'pg_function_is_visible',
    'pg_opclass_is_visible',
    'pg_operator_is_visible',
    'pg_opfamily_is_visible',
    'pg_statistics_obj_is_visible',
    'pg_table_is_visible',
    'pg_ts_config_is_visible',
    'pg_ts_dict_is_visible',
    'pg_ts_parser_is_visible',
    'pg_ts_template_is_visible',
    'pg_type_is_visible',
    // Of a server that isn't a standby, and of a session without SYSTEM_USER
    'pg_last_wal_receive_lsn',
    'pg_last_wal_replay_lsn',
    'pg_last_xact_replay_timestamp',
    'system_user',
    // NULL where a strict path is not there and errors are suppressed, as `@?` does.
    'jsonb_path_exists',
    'jsonb_path_exists_tz',
    'jsonb_path_exists_opr',
    // The intersection of two that don't meet, or the closest point to a parallel or NaN one:
    // `#` and `##`.
    'box_intersect',
    'lseg_interpt',
    'line_interpt',
    'close_ps',
    'close_pb',
    'close_pl',
    'close_sb',
    'close_ls',
    'close_lseg',
    // Of a path of one point, or an open path and a closed one: area(), `+` and `<->`
    'area',
    'path_add',
    'path_distance',
    // Of NaN or infinity. Of an infinite date or timestamp, a field that doesn't grow with it,
    // such as the day, is NULL; the year and the epoch are infinite.
    'scale',
    'min_scale',
    'date_part',
    'extract',
    // An infinite timestamp has no time of day: its cast to time is NULL too.
    'time',
    'timetz',
    // With an empty format
    'to_number',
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

/**
 * Functions that are not strict, but give a value whatever their input: but for a VARIADIC
 * call, whose array is NULL, as in `concat(variadic null::text[])`.
 */
export const nonStrictButNotNull = new Set([
    'concat',
    'concat_ws',
    'format',
    'num_nulls',
    'num_nonnulls',
    'json_build_object',
    'jsonb_build_object',
    'json_build_array',
    'jsonb_build_array'
]);

/**
 * Strict functions of Postgres' own that give a value for any non-null arguments, of those that
 * statements commonly call. Two names have overloads that don't, which the analysis tells apart:
 * lower() and upper() of a range (rangeBounds), and substring() by a pattern. Only the analysis
 * of a described statement reads the set: see the top of the file.
 */
export const strictNotNull = new Set([
    // Text
    'lower',
    'upper',
    'initcap',
    'casefold',
    'length',
    'char_length',
    'character_length',
    'octet_length',
    'bit_length',
    'btrim',
    'ltrim',
    'rtrim',
    'substr',
    'substring',
    'overlay',
    'replace',
    'translate',
    'left',
    'right',
    'lpad',
    'rpad',
    'repeat',
    'reverse',
    'split_part',
    'strpos',
    'position',
    'starts_with',
    'ascii',
    'chr',
    'to_hex',
    'md5',
    'sha224',
    'sha256',
    'sha384',
    'sha512',
    'quote_ident',
    'quote_literal',
    'regexp_replace',
    'regexp_count',
    'regexp_like',
    'regexp_matches',
    // Numbers
    'abs',
    'sign',
    'round',
    'trunc',
    'floor',
    'ceil',
    'ceiling',
    'trim_scale',
    'mod',
    'div',
    'gcd',
    'lcm',
    'sqrt',
    'cbrt',
    'exp',
    'ln',
    'log',
    'log10',
    'power',
    'pow',
    'factorial',
    'degrees',
    'radians',
    'pi',
    'width_bucket',
    'random',
    // Arrays
    'cardinality',
    'array_to_string',
    'array_reverse',
    'array_sort',
    'array_shuffle',
    'array_sample',
    'generate_series',
    'generate_subscripts',
    // JSON: a JSON null is a value
    'to_json',
    'to_jsonb',
    'row_to_json',
    'array_to_json',
    'json_object',
    'jsonb_object',
    'json_typeof',
    'jsonb_typeof',
    'json_array_length',
    'jsonb_array_length',
    'json_strip_nulls',
    'jsonb_strip_nulls',
    'jsonb_pretty',
    'jsonb_set',
    'jsonb_insert',
    'json_array_elements',
    'jsonb_array_elements',
    'json_object_keys',
    'jsonb_object_keys',
    // Dates and times
    'now',
    'statement_timestamp',
    'clock_timestamp',
    'transaction_timestamp',
    'age',
    'date_bin',
    'date_add',
    'date_subtract',
    'timezone',
    'isfinite',
    'justify_days',
    'justify_hours',
    'justify_interval',
    'make_date',
    'make_time',
    'make_interval',
    'to_timestamp',
    'to_date',
    // Text search
    'to_tsvector',
    'to_tsquery',
    'plainto_tsquery',
    'phraseto_tsquery',
    'websearch_to_tsquery',
    'setweight',
    'ts_rank',
    'ts_rank_cd',
    'ts_headline',
    // The session and the database
    'gen_random_uuid',
    'uuidv4',
    'uuidv7',
    'version',
    'current_database',
    'pg_backend_pid',
    'txid_current',
    'nextval',
    'currval',
    'setval'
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

/** Window functions that are never NULL. ntile() is NULL for a NULL argument. */
export const windowNotNull = new Set([
    'row_number',
    'rank',
    'dense_rank',
    'percent_rank',
    'cume_dist'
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
