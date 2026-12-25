//! Kubernetes support: browse the files of running containers through `kubectl`.
//!
//! Orbit drives the user's own `kubectl` instead of talking to the API server directly, so the
//! kubeconfig, its contexts and its credential plugins (EKS, GKE, OIDC...) work as they do in a
//! shell. The cluster is shown as a tree of virtual folders (see [`path`]):
//! namespaces, then pods, then containers, then each container's file system.

pub mod client;
pub mod kubectl;
pub mod path;
pub mod terminal;
