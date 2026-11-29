-- BOS-2997: Backlog takes a re-check date too. The state-clock trigger (0061) cleared "blocked until" and its reason on every
-- write whose state was not blocked; it now spares Backlog. Any other state still clears them. The clock part is unchanged.
CREATE OR REPLACE FUNCTION "tickets_state_clock"() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'UPDATE' AND NEW.system_state IS DISTINCT FROM OLD.system_state AND NEW.state_changed_at IS NOT DISTINCT FROM OLD.state_changed_at THEN
		NEW.state_changed_at = now();
	END IF;
	IF NEW.system_state NOT IN ('blocked', 'backlog') THEN
		NEW.blocked_until = NULL;
		NEW.blocked_until_reason = NULL;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
