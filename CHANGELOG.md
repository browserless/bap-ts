# Changelog

## [2.4.1](https://github.com/browserless/bap-ts/compare/v2.4.0...v2.4.1) (2026-12-28)


### Bug Fixes

* always send a time limit with solve() ([#13](https://github.com/browserless/bap-ts/issues/13)) ([1dd84b0](https://github.com/browserless/bap-ts/commit/1dd84b079630fda8c64daeecedcf4013cbe0d5c2))
* describe waitForEvent as DOM-events-only ([#8](https://github.com/browserless/bap-ts/issues/8)) ([ea15dd9](https://github.com/browserless/bap-ts/commit/ea15dd9a64e2f776f2ca9589d53892795c38bcf4))

## [2.4.0](https://github.com/browserless/bap-ts/compare/v2.3.0...v2.4.0) (2026-12-15)


### Features

* expose WebSocket close code and reason on ConnectionError ([02c8c0b](https://github.com/browserless/bap-ts/commit/02c8c0b0ac3603d61f73687e4d7611ec0b0f486a))


### Bug Fixes

* follow the preferences() session timeout in the client deadline ([02c8c0b](https://github.com/browserless/bap-ts/commit/02c8c0b0ac3603d61f73687e4d7611ec0b0f486a))

## 2.3.0 (2026-11-19)


### Features

* pair clicks with navigation waits

## 2.2.0 (2026-11-11)


### Features

* accept the rich instructions card over liveURL


### Bug Fixes

* reuse selector expression across query handles

## 2.1.0 (2026-10-08)


### Features

* add support for live URL handoffs and completion events

## 2.0.0 (2026-09-22)


### ⚠ BREAKING CHANGES

* bound the BQL connect and stop over-selecting response fields

### Bug Fixes

* **deps:** bump nanoid to 3.3.18 to clear security alert
* give every operation with a server-side timeout transport headroom
* harden SDK docs generation


### Performance Improvements

* bound the BQL connect and stop over-selecting response fields
