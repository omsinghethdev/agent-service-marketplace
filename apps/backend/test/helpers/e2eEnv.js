// Import right after ./testEnv.js (before any src/ module) in the end-to-end
// test. It shortens the delivery grace period so the DELIVERY_TIMEOUT run
// (PRD.md §13 criterion 11) finishes in seconds with real time, without SQL
// time shifts. dotenv does not override variables that are already set.
process.env.ORDER_DELIVERY_GRACE_SECONDS = '1';
