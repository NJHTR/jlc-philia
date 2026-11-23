package com.gdjl.im.workspace.service;

import com.gdjl.im.workspace.dto.SearchResponse;

public interface SearchService {
    SearchResponse search(long userId, String query);
}