//! S3 features that have no SFTP counterpart.

use orbit_lib::provider::StorageProvider;

use crate::common::*;

/// Listings come in pages of 1000 objects.
#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn folder_larger_than_one_listing_page() {
    const COUNT: usize = 1050;
    let provider = s3().await;
    let dir = unique_name("pages");
    let mut puts = tokio::task::JoinSet::new();
    for i in 0..COUNT {
        let put = provider
            .client()
            .put_object()
            .bucket(S3_BUCKET)
            .key(format!("{dir}/{i:04}"))
            .body(b"x".to_vec().into());
        puts.spawn(async move { put.send().await.map(|_| ()) });
        if puts.len() >= 32 {
            puts.join_next().await.unwrap().unwrap().unwrap();
        }
    }
    while let Some(put) = puts.join_next().await {
        put.unwrap().unwrap();
    }

    let expected: Vec<String> = (0..COUNT).map(|i| format!("{i:04}")).collect();
    assert_eq!(names(&provider, &format!("/{dir}")).await, expected);
    assert_eq!(
        provider
            .dir_size(&format!("/{dir}"))
            .await
            .unwrap()
            .file_count,
        COUNT as u64
    );

    // Both delete objects while going through the pages.
    let moved = format!("/{dir}-moved");
    provider.rename(&format!("/{dir}"), &moved).await.unwrap();
    assert!(names(&provider, &format!("/{dir}")).await.is_empty());
    assert_eq!(names(&provider, &moved).await, expected);
    provider.delete(&moved, true).await.unwrap();
    assert!(names(&provider, &moved).await.is_empty());
}

#[tokio::test]
#[ignore = "needs the servers of tests/docker-compose.yml"]
async fn presigned_url_gives_anonymous_access_to_one_file() {
    let provider = s3().await;
    let local = LocalDir::new();
    let path = format!("/{}/été & co.txt", unique_name("share"));
    put(&provider, &local, &path, b"shared").await;

    let url = provider.presigned_url(&path, 60).await.unwrap();
    let response = reqwest::get(&url).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.bytes().await.unwrap(), b"shared".as_slice());

    let unsigned = url.split('?').next().unwrap();
    assert_eq!(reqwest::get(unsigned).await.unwrap().status(), 403);
}
