SET search_path = work;
INSERT INTO node (node_id) VALUES ('node-a'),('node-b'),('node-c');
INSERT INTO actor VALUES ('owner','owner',NULL,NULL),('iyen','lead','node-a',NULL),('po','role_bot','node-b','iyen'),('plan','role_bot','node-b','iyen'),
 ('design','role_bot','node-b','iyen'),('dev','role_bot','node-b','iyen'),('pm','role_bot','node-b','iyen'),('ops','program',NULL,'iyen'),('receiver','program',NULL,'iyen');
-- 시험에서는 어느 기기든 누구 이름으로나 적게 둔다. 실제 배정과 거절은 test_schema.py와 test_access.py가 본다.
INSERT INTO node_actor SELECT n.node_id, a.actor_id FROM node n, actor a;
INSERT INTO repo_policy (repo, required) VALUES ('r','{review}'),('example/app','{review}');
INSERT INTO deploy_target VALUES ('deploy:p','r'),('deploy:app-prod','example/app');
