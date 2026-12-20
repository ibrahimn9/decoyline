-- After a decision, the api says whether the next refresh will use new rules (LLD 6 §3). The
-- function reads nothing that the api can't read already, and never the sealed keys.
GRANT EXECUTE ON FUNCTION current_rules(uuid) TO decoyline_api;
