//! Runlight's tables: the database driver a store needs ([`Db`]), the rows
//! it keeps, and [`SqlStore`], the same tables and statements as the
//! TypeScript SDK's store on SQLite, Postgres, and MySQL or MariaDB. The
//! drivers over sqlx are the runlight-sqlx crate.

mod db;
mod prefixed;
mod rows;
pub(crate) mod sql;
mod sql_store;

pub use db::*;
pub use prefixed::{LOCK_WAIT, PREFIX, Prefixed, TABLES, TablesBusyError, check_prefix, lock_wait, lock_wait_in_tests};
pub use rows::*;
pub use sql::{
    BOUNCE_MS, CONVERSIONS_LISTED, EVENT_TAIL_MS, FUNNEL_VISITS, JOURNEY_VISITS, MYSQL_COLLATION, PATH_VISITS, js_order,
};
pub use sql_store::SqlStore;
