use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock};

use crate::error::{AppError, coded};
use crate::provider::StorageProvider;

/// Future building a fresh provider for a profile whose connection was lost.
pub type ReconnectFuture =
    Pin<Box<dyn Future<Output = Result<Arc<dyn StorageProvider>, AppError>> + Send>>;

/// Rebuilds the connection of a profile with the settings it was opened with.
pub type Reconnector = Arc<dyn Fn() -> ReconnectFuture + Send + Sync>;

/// Upper bound for one automatic reconnection (it may show a host key prompt).
const RECONNECT_TIMEOUT: Duration = Duration::from_secs(90);

/// Address of the provider behind an `Arc`, to tell whether it was replaced.
fn provider_addr(provider: &Arc<dyn StorageProvider>) -> *const () {
    Arc::as_ptr(provider) as *const ()
}

struct ConnectingSession {
    generation: u64,
    cancel_tx: Option<tokio::sync::watch::Sender<bool>>,
}

pub struct SessionManager {
    providers: Arc<RwLock<HashMap<String, Arc<dyn StorageProvider>>>>,
    active_profile_id: Arc<RwLock<Option<String>>>,
    connecting_sessions: Arc<RwLock<HashMap<String, ConnectingSession>>>,
    reconnectors: Arc<RwLock<HashMap<String, Reconnector>>>,
    /// One lock per profile so concurrent failures trigger a single reconnection.
    reconnect_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionManager {
    pub fn new() -> Self {
        Self {
            providers: Arc::new(RwLock::new(HashMap::new())),
            active_profile_id: Arc::new(RwLock::new(None)),
            connecting_sessions: Arc::new(RwLock::new(HashMap::new())),
            reconnectors: Arc::new(RwLock::new(HashMap::new())),
            reconnect_locks: Mutex::new(HashMap::new()),
        }
    }

    /// Déclare le début d'une tentative de connexion et retourne un numéro de génération unique
    /// ainsi qu'un receiver signalant une éventuelle annulation / déconnexion.
    pub async fn start_connecting(
        &self,
        profile_id: &str,
    ) -> (u64, tokio::sync::watch::Receiver<bool>) {
        let mut sessions = self.connecting_sessions.write().await;
        let next_gen = sessions.get(profile_id).map(|s| s.generation).unwrap_or(0) + 1;
        let (tx, rx) = tokio::sync::watch::channel(false);
        sessions.insert(
            profile_id.to_string(),
            ConnectingSession {
                generation: next_gen,
                cancel_tx: Some(tx),
            },
        );
        (next_gen, rx)
    }

    /// Valide l'installation du provider uniquement si aucune déconnexion n'a eu lieu entre-temps.
    /// `reconnector`, when given, lets the session be rebuilt automatically if it drops.
    pub async fn complete_connecting(
        &self,
        profile_id: &str,
        generation: u64,
        provider: Arc<dyn StorageProvider>,
        reconnector: Option<Reconnector>,
    ) -> bool {
        let mut sessions = self.connecting_sessions.write().await;
        if sessions.get(profile_id).map(|s| s.generation) != Some(generation) {
            // Une déconnexion ou une nouvelle tentative de connexion a eu lieu entre-temps
            return false;
        }
        if let Some(session) = sessions.get_mut(profile_id) {
            session.cancel_tx = None;
        }

        let mut reconnectors = self.reconnectors.write().await;
        match reconnector {
            Some(r) => reconnectors.insert(profile_id.to_string(), r),
            None => reconnectors.remove(profile_id),
        };
        drop(reconnectors);

        let mut map = self.providers.write().await;
        map.insert(profile_id.to_string(), provider);
        let mut active = self.active_profile_id.write().await;
        *active = Some(profile_id.to_string());
        true
    }

    pub async fn set_provider(&self, profile_id: String, provider: Arc<dyn StorageProvider>) {
        let mut map = self.providers.write().await;
        map.insert(profile_id.clone(), provider);
        let mut active = self.active_profile_id.write().await;
        *active = Some(profile_id);
    }

    pub async fn remove_provider(&self, profile_id: &str) {
        // Déclenche l'annulation immédiate de toute connexion en cours pour ce profil
        let mut sessions = self.connecting_sessions.write().await;
        if let Some(session) = sessions.get_mut(profile_id) {
            session.generation += 1;
            if let Some(tx) = session.cancel_tx.take() {
                let _ = tx.send(true);
            }
        }
        drop(sessions);

        self.reconnectors.write().await.remove(profile_id);
        let mut map = self.providers.write().await;
        map.remove(profile_id);
        let mut active = self.active_profile_id.write().await;
        if active.as_deref() == Some(profile_id) {
            *active = None;
        }
    }

    /// Returns the provider of `profile_id` (or of the active profile).
    ///
    /// When its connection was lost (SSH session closed), it is rebuilt transparently first.
    pub async fn get_provider(
        &self,
        profile_id: Option<&str>,
    ) -> Result<Arc<dyn StorageProvider>, AppError> {
        let (id, provider) = self.lookup(profile_id).await?;
        if provider.is_connected() {
            return Ok(provider);
        }
        self.reconnect(&id, &provider).await
    }

    async fn lookup(
        &self,
        profile_id: Option<&str>,
    ) -> Result<(String, Arc<dyn StorageProvider>), AppError> {
        let target_id = match profile_id {
            Some(id) => Some(id.to_string()),
            None => self.active_profile_id.read().await.clone(),
        };

        if let Some(id) = target_id {
            if let Some(provider) = self.providers.read().await.get(&id) {
                return Ok((id, provider.clone()));
            }
        }

        Err(AppError::NotConnected(coded(
            "session.not_connected",
            "No active connection: connect to a profile first",
        )))
    }

    async fn generation(&self, profile_id: &str) -> u64 {
        self.connecting_sessions
            .read()
            .await
            .get(profile_id)
            .map(|s| s.generation)
            .unwrap_or(0)
    }

    /// Rebuilds the connection of `profile_id` (or of the active profile) when `stale` is
    /// still its provider: used once a transfer found the session unresponsive even though
    /// it was not reported closed yet.
    pub async fn force_reconnect(
        &self,
        profile_id: Option<&str>,
        stale: &Arc<dyn StorageProvider>,
    ) -> Result<Arc<dyn StorageProvider>, AppError> {
        let (id, _) = self.lookup(profile_id).await?;
        self.reconnect(&id, stale).await
    }

    /// Replaces `stale`, the provider of `profile_id` whose connection was lost, by a new one.
    ///
    /// Concurrent callers share a single reconnection: whoever comes second gets the provider
    /// the first one installed. Fails when the profile was disconnected (or reconnected by the
    /// user) meanwhile, or when it has no way to reconnect.
    pub async fn reconnect(
        &self,
        profile_id: &str,
        stale: &Arc<dyn StorageProvider>,
    ) -> Result<Arc<dyn StorageProvider>, AppError> {
        let lock = self
            .reconnect_locks
            .lock()
            .await
            .entry(profile_id.to_string())
            .or_default()
            .clone();
        let _guard = lock.lock().await;

        let (_, current) = self.lookup(Some(profile_id)).await?;
        if provider_addr(&current) != provider_addr(stale) {
            // Already replaced by another caller (or by a manual reconnection).
            return Ok(current);
        }
        let Some(reconnector) = self.reconnectors.read().await.get(profile_id).cloned() else {
            return Ok(current);
        };

        let generation = self.generation(profile_id).await;
        let fresh = match tokio::time::timeout(RECONNECT_TIMEOUT, reconnector()).await {
            Ok(res) => res?,
            Err(_) => {
                return Err(AppError::Ssh(coded(
                    "session.reconnect_timeout",
                    "Reconnection failed: the server is not responding",
                )));
            }
        };

        // Same lock order as `complete_connecting`: sessions, then providers.
        let sessions = self.connecting_sessions.read().await;
        let generation_now = sessions.get(profile_id).map(|s| s.generation).unwrap_or(0);
        let mut map = self.providers.write().await;
        let still_stale = map
            .get(profile_id)
            .is_some_and(|p| provider_addr(p) == provider_addr(stale));
        if !still_stale || generation_now != generation {
            return Err(AppError::Cancelled(coded(
                "session.reconnect_cancelled",
                "Reconnection cancelled: the profile was disconnected in the meantime",
            )));
        }
        map.insert(profile_id.to_string(), fresh.clone());
        Ok(fresh)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[tokio::test]
    async fn test_cancellation_signal_on_remove_provider() {
        let session = SessionManager::new();
        let (gen1, mut cancel_rx) = session.start_connecting("profile-test").await;
        assert_eq!(gen1, 1);
        assert!(!*cancel_rx.borrow());

        // Calling remove_provider (disconnect) immediately triggers the cancel signal
        session.remove_provider("profile-test").await;
        assert!(cancel_rx.changed().await.is_ok());
        assert!(*cancel_rx.borrow());
    }

    #[tokio::test]
    async fn test_complete_connecting_fails_if_disconnected() {
        let session = SessionManager::new();
        let (gen1, _) = session.start_connecting("profile-test").await;

        // Disconnect occurs during connection, invalidating gen1
        session.remove_provider("profile-test").await;

        // Next connect attempt gets gen 3 (gen1 was 1, disconnect bumped to 2, next is 3)
        let (gen2, _) = session.start_connecting("profile-test").await;
        assert_eq!(gen2, 3);
        assert_ne!(gen1, gen2);
    }

    use crate::models::{FileEntry, SudoCapability};
    use crate::transfer::TransferHandle;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// Provider whose connection state is driven by the test.
    pub(crate) struct FakeProvider {
        connected: AtomicBool,
        /// Errors of the next downloads, last one first.
        pub(crate) download_errors: std::sync::Mutex<Vec<AppError>>,
    }

    impl FakeProvider {
        pub(crate) fn new(connected: bool) -> Arc<Self> {
            Arc::new(Self {
                connected: AtomicBool::new(connected),
                download_errors: Default::default(),
            })
        }
    }

    #[async_trait::async_trait]
    impl StorageProvider for FakeProvider {
        async fn list_dir(&self, _: &str) -> Result<Vec<FileEntry>, AppError> {
            Ok(Vec::new())
        }
        async fn create_dir(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn delete(&self, _: &str, _: bool) -> Result<(), AppError> {
            Ok(())
        }
        async fn rename(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn create_file(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        async fn copy(&self, _: &str, _: &str, _: bool) -> Result<(), AppError> {
            Ok(())
        }
        async fn read_preview(&self, _: &str, _: usize) -> Result<Vec<u8>, AppError> {
            Ok(Vec::new())
        }
        async fn upload_file(
            &self,
            _: PathBuf,
            _: String,
            _: &mut TransferHandle,
        ) -> Result<(), AppError> {
            Ok(())
        }
        async fn download_file(
            &self,
            _: String,
            _: PathBuf,
            _: &mut TransferHandle,
        ) -> Result<(), AppError> {
            self.download_errors
                .lock()
                .unwrap()
                .pop()
                .map_or(Ok(()), Err)
        }
        async fn set_permissions(
            &self,
            _: &str,
            _: Option<u32>,
            _: Option<&str>,
            _: Option<&str>,
            _: bool,
        ) -> Result<(), AppError> {
            Ok(())
        }
        fn is_connected(&self) -> bool {
            self.connected.load(Ordering::SeqCst)
        }
        fn sudo_capability(&self) -> SudoCapability {
            SudoCapability::None
        }
    }

    /// Reconnector counting its calls and returning connected providers after `delay_ms`.
    fn counting_reconnector(calls: Arc<AtomicUsize>, delay_ms: u64) -> Reconnector {
        Arc::new(move || {
            let calls = Arc::clone(&calls);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                Ok(FakeProvider::new(true) as Arc<dyn StorageProvider>)
            })
        })
    }

    async fn connect(
        session: &SessionManager,
        provider: Arc<dyn StorageProvider>,
        reconnector: Option<Reconnector>,
    ) {
        let (generation, _) = session.start_connecting("p").await;
        assert!(
            session
                .complete_connecting("p", generation, provider, reconnector)
                .await
        );
    }

    #[tokio::test]
    async fn get_provider_rebuilds_a_closed_session() {
        let session = SessionManager::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let dead: Arc<dyn StorageProvider> = FakeProvider::new(false);
        connect(
            &session,
            dead.clone(),
            Some(counting_reconnector(calls.clone(), 0)),
        )
        .await;

        let provider = session.get_provider(Some("p")).await.unwrap();
        assert!(provider.is_connected());
        assert_ne!(provider_addr(&provider), provider_addr(&dead));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // The fresh provider is installed: no further reconnection.
        session.get_provider(Some("p")).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn concurrent_failures_share_one_reconnection() {
        let session = SessionManager::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let dead: Arc<dyn StorageProvider> = FakeProvider::new(false);
        connect(
            &session,
            dead.clone(),
            Some(counting_reconnector(calls.clone(), 30)),
        )
        .await;

        let (a, b, c) = tokio::join!(
            session.force_reconnect(Some("p"), &dead),
            session.force_reconnect(Some("p"), &dead),
            session.get_provider(Some("p")),
        );
        let (a, b, c) = (a.unwrap(), b.unwrap(), c.unwrap());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(provider_addr(&a), provider_addr(&b));
        assert_eq!(provider_addr(&a), provider_addr(&c));
    }

    #[tokio::test]
    async fn disconnect_during_reconnection_wins() {
        let session = Arc::new(SessionManager::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let dead: Arc<dyn StorageProvider> = FakeProvider::new(false);
        connect(
            &session,
            dead.clone(),
            Some(counting_reconnector(calls.clone(), 50)),
        )
        .await;

        let reconnecting = {
            let session = Arc::clone(&session);
            let dead = dead.clone();
            tokio::spawn(async move { session.force_reconnect(Some("p"), &dead).await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        session.remove_provider("p").await;

        assert!(matches!(
            reconnecting.await.unwrap(),
            Err(AppError::Cancelled(_))
        ));
        assert!(session.get_provider(Some("p")).await.is_err());
    }

    #[tokio::test]
    async fn provider_without_reconnector_is_returned_as_is() {
        let session = SessionManager::new();
        let dead: Arc<dyn StorageProvider> = FakeProvider::new(false);
        connect(&session, dead.clone(), None).await;
        let provider = session.get_provider(Some("p")).await.unwrap();
        assert_eq!(provider_addr(&provider), provider_addr(&dead));
    }
}
