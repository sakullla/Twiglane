use std::sync::Arc;

/// 进度出口。桌面端接到 IPC 通道，测试直接观察收到的进度。
pub struct Channel<T>(Arc<dyn Fn(T) + Send + Sync>);

impl<T> Clone for Channel<T> {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

impl<T> Channel<T> {
    pub fn new(on_progress: impl Fn(T) + Send + Sync + 'static) -> Self {
        Self(Arc::new(on_progress))
    }

    /// 界面已离开时进度没有接收方，不影响操作本身。
    pub(crate) fn send(&self, progress: T) {
        (self.0)(progress);
    }
}
