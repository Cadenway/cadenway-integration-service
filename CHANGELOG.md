# Changelog

## [0.4.0](https://github.com/Cadenway/cadenway-integration-service/compare/v0.3.0...v0.4.0) (2026-12-03)


### Features

* **git:** admit and dispatch verified provider webhooks ([#27](https://github.com/Cadenway/cadenway-integration-service/issues/27)) ([955001d](https://github.com/Cadenway/cadenway-integration-service/commit/955001d7c4775ad14eaf49338742a931c0a3ede8))
* **integration:** provision Git bindings safely from the operator CLI ([#31](https://github.com/Cadenway/cadenway-integration-service/issues/31)) ([461f29a](https://github.com/Cadenway/cadenway-integration-service/commit/461f29a0743f22b227f71807da470985f04fa8a3))
* **integration:** publish verified Git link facts ([#29](https://github.com/Cadenway/cadenway-integration-service/issues/29)) ([bf206b4](https://github.com/Cadenway/cadenway-integration-service/commit/bf206b4d2abb788514a7f49d6a86d4c0dad7eeca))
* **integration:** read task git links and project their provider members ([#34](https://github.com/Cadenway/cadenway-integration-service/issues/34)) ([bbf0c83](https://github.com/Cadenway/cadenway-integration-service/commit/bbf0c83943fc80e40a7457db71a86ac208983a2a))
* **organization-deletion:** stop webhooks and erase the git data of deleted organizations ([#37](https://github.com/Cadenway/cadenway-integration-service/issues/37)) ([69e557a](https://github.com/Cadenway/cadenway-integration-service/commit/69e557a3921595b7684abaeba728ebed25bb4632))


### Bug Fixes

* **integration:** harden Git webhook admission and retries ([#30](https://github.com/Cadenway/cadenway-integration-service/issues/30)) ([aa3d2d1](https://github.com/Cadenway/cadenway-integration-service/commit/aa3d2d1b056202fbccbd878ffa21d44ffd2b40e0))
* **organization-deletion:** reconcile the webhooks stops with organization-service ([#38](https://github.com/Cadenway/cadenway-integration-service/issues/38)) ([1ad7bf6](https://github.com/Cadenway/cadenway-integration-service/commit/1ad7bf6b240f74c230c9cc15b5fb171a5139604f))

## [0.3.0](https://github.com/Cadenway/cadenway-integration-service/compare/v0.2.0...v0.3.0) (2026-11-16)


### Features

* wire messaging and the outbox onto nest-common 0.3.0 ([#19](https://github.com/Cadenway/cadenway-integration-service/issues/19)) ([0462c2e](https://github.com/Cadenway/cadenway-integration-service/commit/0462c2e8e7cb2eed8319199a12304dfe1241550a))


### Bug Fixes

* **deploy:** keep the migrator url out of the running service ([#21](https://github.com/Cadenway/cadenway-integration-service/issues/21)) ([d6c1f72](https://github.com/Cadenway/cadenway-integration-service/commit/d6c1f72ff54a4159d9a178d91960b72c4171bf35))

## [0.2.0](https://github.com/Cadenway/cadenway-integration-service/compare/v0.1.0...v0.2.0) (2026-11-15)


### Features

* wire the service onto the published service kit ([#16](https://github.com/Cadenway/cadenway-integration-service/issues/16)) ([6297e40](https://github.com/Cadenway/cadenway-integration-service/commit/6297e40c64de802ba82f5077998265a86491e218))

## 0.1.0 (2026-11-12)


### Bug Fixes

* **deploy:** sign the deploy commits with the bot's noreply address ([#3](https://github.com/Cadenway/cadenway-integration-service/issues/3)) ([267833d](https://github.com/Cadenway/cadenway-integration-service/commit/267833dc1b65689ad445ce3675f769300e142288))
