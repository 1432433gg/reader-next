use crate::error::error::AppError;
use crate::model::book_source::BookSource;
use crate::util::time::now_ts;
use sha2::{Digest, Sha256};
use sqlx::{Row, SqliteConnection, SqlitePool};

const VERIFICATION_REVISION_PREFIX: &str = "webview-verification-revision:";

fn preference_key(url: &str) -> String {
    format!("webview-force:{}", hex::encode(Sha256::digest(url.as_bytes())))
}

fn verification_revision_key(source_url: &str) -> String {
    format!("{VERIFICATION_REVISION_PREFIX}{}", hex::encode(Sha256::digest(source_url.as_bytes())))
}

async fn update_verification_revision(connection: &mut SqliteConnection, user: &str, source_url: &str) -> Result<(), AppError> {
    let generation = format!("\"{}\"", uuid::Uuid::new_v4());
    sqlx::query(
        "INSERT INTO json_documents (namespace, name, json, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(namespace, name) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at",
    ).bind(user).bind(verification_revision_key(source_url)).bind(generation).bind(now_ts())
        .execute(connection).await?;
    Ok(())
}

#[derive(Clone)]
pub struct BookSourceRepo {
    pool: SqlitePool,
}

impl BookSourceRepo {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn upsert(
        &self,
        user_ns: &str,
        source: &BookSource,
        json: &str,
    ) -> Result<(), AppError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO book_sources (user_ns, book_source_url, book_source_name, json, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(user_ns, book_source_url) DO UPDATE SET book_source_name=excluded.book_source_name, json=excluded.json, updated_at=excluded.updated_at"
        )
        .bind(user_ns)
        .bind(&source.book_source_url)
        .bind(&source.book_source_name)
        .bind(json)
        .bind(now_ts())
        .execute(&mut *transaction)
        .await?;
        update_verification_revision(&mut transaction, user_ns, &source.book_source_url).await?;
        transaction.commit().await?;
        Ok(())
    }

    pub async fn delete(&self, user_ns: &str, book_source_url: &str) -> Result<(), AppError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("DELETE FROM book_sources WHERE user_ns=?1 AND book_source_url=?2")
            .bind(user_ns)
            .bind(book_source_url)
            .execute(&mut *transaction)
            .await?;
        sqlx::query("DELETE FROM json_documents WHERE namespace=?1 AND name IN (?2,?3)")
            .bind(user_ns).bind(verification_revision_key(book_source_url)).bind(preference_key(book_source_url))
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    pub async fn delete_all(&self, user_ns: &str) -> Result<(), AppError> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("DELETE FROM book_sources WHERE user_ns=?1")
            .bind(user_ns)
            .execute(&mut *transaction)
            .await?;
        sqlx::query("DELETE FROM json_documents WHERE namespace=?1 AND (name LIKE ?2 OR name LIKE 'webview-force:%')")
            .bind(user_ns).bind(format!("{VERIFICATION_REVISION_PREFIX}%"))
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    pub async fn get(
        &self,
        user_ns: &str,
        book_source_url: &str,
    ) -> Result<Option<String>, AppError> {
        let row =
            sqlx::query("SELECT json FROM book_sources WHERE user_ns=?1 AND book_source_url=?2")
                .bind(user_ns)
                .bind(book_source_url)
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|r| r.get::<String, _>("json")))
    }

    pub async fn webview_preference(&self, user: &str, url: &str, update: Option<bool>) -> Result<bool, AppError> {
        let name = preference_key(url);
        if let Some(force) = update {
            if force {
                let changed = sqlx::query(
                    "INSERT INTO json_documents(namespace,name,json,updated_at)
                     SELECT user_ns,?3,'true',?4 FROM book_sources WHERE user_ns=?1 AND book_source_url=?2
                     ON CONFLICT(namespace,name) DO UPDATE SET json='true',updated_at=excluded.updated_at"
                ).bind(user).bind(url).bind(&name).bind(now_ts()).execute(&self.pool).await?;
                if changed.rows_affected() == 0 { return Err(AppError::NotFound("未找到已保存的书源".into())); }
            } else {
                sqlx::query("DELETE FROM json_documents WHERE namespace=?1 AND name=?2")
                    .bind(user).bind(&name).execute(&self.pool).await?;
            }
            return Ok(force);
        }
        Ok(sqlx::query_scalar::<_, i64>("SELECT 1 FROM json_documents WHERE namespace=?1 AND name=?2 AND json='true'")
            .bind(user).bind(name).fetch_optional(&self.pool).await?.is_some())
    }

    pub async fn verification_source(
        &self, user: &str, source_url: &str,
    ) -> Result<Option<(String, String)>, AppError> {
        Ok(sqlx::query_as(
            "SELECT s.json, COALESCE(d.json, '') FROM book_sources s \
             LEFT JOIN json_documents d ON d.namespace=s.user_ns AND d.name=?3 \
             WHERE s.user_ns=?1 AND s.book_source_url=?2",
        ).bind(user).bind(source_url).bind(verification_revision_key(source_url))
         .fetch_optional(&self.pool).await?)
    }

    pub async fn list(&self, user_ns: &str) -> Result<Vec<String>, AppError> {
        let rows =
            sqlx::query("SELECT json FROM book_sources WHERE user_ns=?1 ORDER BY updated_at DESC")
                .bind(user_ns)
                .fetch_all(&self.pool)
                .await?;
        Ok(rows
            .into_iter()
            .map(|r| r.get::<String, _>("json"))
            .collect())
    }

    pub async fn copy_to(&self, from_ns: &str, to_ns: &str) -> Result<i64, AppError> {
        let rows = sqlx::query("SELECT book_source_url, book_source_name, json, updated_at FROM book_sources WHERE user_ns=?1")
            .bind(from_ns)
            .fetch_all(&self.pool)
            .await?;
        let count = rows.len() as i64;
        let mut transaction = self.pool.begin().await?;
        for row in rows {
            let url: String = row.get("book_source_url");
            let name: String = row.get("book_source_name");
            let json: String = row.get("json");
            let updated_at: i64 = row.get("updated_at");
            sqlx::query(
                "INSERT INTO book_sources (user_ns, book_source_url, book_source_name, json, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) \
                 ON CONFLICT(user_ns, book_source_url) DO UPDATE SET book_source_name=excluded.book_source_name, json=excluded.json, updated_at=excluded.updated_at"
            )
            .bind(to_ns)
            .bind(&url)
            .bind(&name)
            .bind(&json)
            .bind(updated_at)
            .execute(&mut *transaction)
            .await?;
            update_verification_revision(&mut transaction, to_ns, &url).await?;
        }
        transaction.commit().await?;
        Ok(count)
    }
}
