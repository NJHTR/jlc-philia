package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.workspace.dto.SearchResponse;

public interface SearchApi {
    SearchResponse search(UserEntity user, String query);
}