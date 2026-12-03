INSERT OR IGNORE INTO `assignments` (`agent`, `connection_id`, `default_decision`) SELECT `agent`, `credential_id`, 'allow' FROM `agent_credentials` WHERE `purpose` IN ('model', 'github');
